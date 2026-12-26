import { describe, expect, it } from 'vitest'
import type { Workflow, WorkflowStep } from './workflow'
import {
  estimateFlowLabelSize,
  flowLaneEdges,
  laneMiddle,
  layoutFlow,
  sideways,
  type FlowMetrics,
  type FlowRect,
} from './flow-layout'

const TASK_METRICS: FlowMetrics = {
  nodeW: 264,
  nodeH: 96,
  endSize: 28,
  colGap: 20,
  rowGap: 36,
  laneStart: 36,
  laneGap: 22,
  labelRoom: 96,
  slot: 16,
  inset: 22,
  bend: 14,
  pad: 20,
}

function step(
  id: string,
  outcomes: WorkflowStep['outcomes'],
  extra: Partial<WorkflowStep> = {},
): WorkflowStep {
  return {
    id,
    name: id,
    by: 'agent',
    handIn: 'note',
    youReview: false,
    prompt: id,
    hint: null,
    reviewOf: [],
    tools: { mcp: [], skills: [] },
    outcomes,
    ...extra,
  }
}

function makeWorkflow(steps: WorkflowStep[]): Workflow {
  return {
    format: 1,
    name: 'Test Flow',
    description: '',
    when: '',
    sendBackLimit: 3,
    locales: {},
    steps,
  }
}

function rectsOverlap(a: FlowRect, b: FlowRect, margin = 0): boolean {
  return (
    a.x < b.x + b.width + margin &&
    a.x + a.width + margin > b.x &&
    a.y < b.y + b.height + margin &&
    a.y + a.height + margin > b.y
  )
}

function nodeRects(layout: ReturnType<typeof layoutFlow>, metrics: FlowMetrics): FlowRect[] {
  return layout.nodes.map((node) => ({
    x: node.x,
    y: node.y,
    width: metrics.nodeW,
    height: node.length,
  }))
}

describe('flow-layout back-arrow lanes and label spacing', () => {
  const fourStepTwoBacks = makeWorkflow([
    step('plan', [{ name: 'Approved', to: ['implement'], end: null, limit: null }]),
    step('implement', [{ name: 'Ready', to: ['review'], end: null, limit: null }]),
    step('review', [
      { name: 'Pass', to: ['preview'], end: null, limit: null },
      { name: 'Need fixes', to: ['implement'], end: null, limit: 3 },
    ]),
    step('preview', [
      { name: 'Done', to: [], end: 'done', limit: null },
      { name: 'Fix loading issues', to: ['implement'], end: null, limit: 3 },
    ]),
  ])

  it('keeps long Chinese and English back-arrow labels clear of step cards and each other', () => {
    for (const labels of [
      {
        'review/Need fixes/implement/back': '修复代码审查意见 · 最多 3 次',
        'preview/Fix loading issues/implement/back': '修复加载问题并重试 · 最多 3 次',
      },
      {
        'review/Need fixes/implement/back': 'Needs code review fixes · up to 3 times',
        'preview/Fix loading issues/implement/back': 'Fix loading issues · up to 3 times',
      },
    ]) {
      const layout = layoutFlow(fourStepTwoBacks, TASK_METRICS, {
        labelSizeOf: (edge) => {
          const text = labels[edge.id as keyof typeof labels]
          return text ? estimateFlowLabelSize(text, { fontSize: 11, padX: 12, height: 18 }) : null
        },
      })

      const cards = nodeRects(layout, TASK_METRICS)
      const backEdges = layout.edges.filter((edge) => edge.back)
      expect(backEdges).toHaveLength(2)

      const laneXs = backEdges.map((edge) => edge.label[0])
      expect(new Set(laneXs).size).toBe(2)
      expect(laneXs[1]!).toBeGreaterThan(laneXs[0]!)

      for (const edge of backEdges) {
        const box = edge.labelBox!
        expect(box).not.toBeNull()
        // Label stays strictly inside the layout bounding box.
        expect(box.x).toBeGreaterThanOrEqual(0)
        expect(box.x + box.width).toBeLessThanOrEqual(layout.width)
        expect(box.y).toBeGreaterThanOrEqual(0)
        expect(box.y + box.height).toBeLessThanOrEqual(layout.height)
        // Label never intersects any step card (with horizontal clearance).
        for (const card of cards) {
          expect(rectsOverlap(box, card, 8)).toBe(false)
        }
      }
      // Labels on different back-arrow lanes never intersect each other.
      expect(rectsOverlap(backEdges[0]!.labelBox!, backEdges[1]!.labelBox!, 8)).toBe(false)
    }
  })

  it('keeps three stacked short-span back-arrows on their vertical lanes without jumping onto horizontal runs', () => {
    const workflow = makeWorkflow([
      step('s1', [{ name: 'Next', to: ['s2'], end: null, limit: null }]),
      step('s2', [
        { name: 'Next', to: ['s3'], end: null, limit: null },
        { name: 'Retry s1', to: ['s1'], end: null, limit: 3 },
      ]),
      step('s3', [
        { name: 'Next', to: ['s4'], end: null, limit: null },
        { name: 'Retry s2', to: ['s2'], end: null, limit: 3 },
      ]),
      step('s4', [
        { name: 'Done', to: [], end: 'done', limit: null },
        { name: 'Retry s3', to: ['s3'], end: null, limit: 3 },
      ]),
    ])

    const layout = layoutFlow(workflow, TASK_METRICS, {
      labelSizeOf: (edge) => (edge.back ? { width: 220, height: 18 } : null),
    })

    const cards = nodeRects(layout, TASK_METRICS)
    const backEdges = layout.edges.filter((edge) => edge.back)
    expect(backEdges).toHaveLength(3)

    for (let i = 0; i < backEdges.length; i++) {
      const edge = backEdges[i]!
      const box = edge.labelBox!
      // The label X must match the vertical lane X, never the horizontal entry/exit segment.
      const verticalLaneX = edge.points[1]![0]
      expect(edge.label[0]).toBe(verticalLaneX)
      expect(laneMiddle(edge.points)[0]).toBe(verticalLaneX)
      for (const card of cards) {
        expect(rectsOverlap(box, card, 8)).toBe(false)
      }
      for (let j = i + 1; j < backEdges.length; j++) {
        expect(rectsOverlap(box, backEdges[j]!.labelBox!, 8)).toBe(false)
      }
      expect(box.x + box.width).toBeLessThanOrEqual(layout.width)
    }
  })

  it('keeps left-side back-arrows, right-side back-arrows, and left skip-row labels disjoint from all cards', () => {
    const parallel = makeWorkflow([
      step('split', [
        { name: 'Go', to: ['left', 'right'], end: null, limit: null },
        { name: 'Abort early', to: [], end: 'dropped', limit: null },
      ]),
      step('left', [
        { name: 'Done', to: ['join'], end: null, limit: null },
        { name: 'Redo left', to: ['left'], end: null, limit: 2 },
      ]),
      step('right', [
        { name: 'Done', to: ['join'], end: null, limit: null },
        { name: 'Redo right', to: ['right'], end: null, limit: 2 },
      ]),
      step('join', [
        { name: 'Ship', to: [], end: 'done', limit: null },
        { name: 'Fix left branch', to: ['left'], end: null, limit: 3 },
        { name: 'Fix right branch', to: ['right'], end: null, limit: 3 },
      ]),
    ])

    const layout = layoutFlow(parallel, TASK_METRICS, {
      labelSizeOf: (edge) =>
        edge.back || edge.to === 'end:dropped' ? { width: 170, height: 18 } : null,
    })

    const cards = nodeRects(layout, TASK_METRICS)
    const labeled = layout.edges.filter((edge) => edge.labelBox !== null)
    expect(labeled.length).toBeGreaterThanOrEqual(5)

    for (let i = 0; i < labeled.length; i++) {
      const box = labeled[i]!.labelBox!
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(layout.width)
      for (const card of cards) {
        expect(rectsOverlap(box, card, 8)).toBe(false)
      }
      for (let j = i + 1; j < labeled.length; j++) {
        expect(rectsOverlap(box, labeled[j]!.labelBox!, 8)).toBe(false)
      }
    }
  })

  it('expands lane spacing and layout width when measured label widths grow', () => {
    const narrow = layoutFlow(fourStepTwoBacks, TASK_METRICS, {
      labelSizeOf: (edge) => (edge.back ? { width: 60, height: 18 } : null),
    })
    const wide = layoutFlow(fourStepTwoBacks, TASK_METRICS, {
      labelSizeOf: (edge) => (edge.back ? { width: 220, height: 18 } : null),
    })
    expect(wide.width).toBeGreaterThan(narrow.width)
    const narrowBacks = narrow.edges.filter((edge) => edge.back)
    const wideBacks = wide.edges.filter((edge) => edge.back)
    expect(wideBacks[0]!.label[0]).toBeGreaterThan(narrowBacks[0]!.label[0])
    expect(wideBacks[1]!.label[0] - wideBacks[0]!.label[0]).toBeGreaterThan(
      narrowBacks[1]!.label[0] - narrowBacks[0]!.label[0],
    )
  })

  it('lists exact lane edge ids via flowLaneEdges and preserves disjointness under sideways()', () => {
    const laneIds = flowLaneEdges(fourStepTwoBacks).map((edge) => edge.id)
    const layout = layoutFlow(fourStepTwoBacks, TASK_METRICS, {
      labelSizeOf: (edge) => (edge.back ? { width: 180, height: 18 } : null),
    })
    const backIds = layout.edges.filter((edge) => edge.back).map((edge) => edge.id)
    expect(new Set(laneIds)).toEqual(new Set(backIds))

    const turned = sideways(layout)
    const turnedCards: FlowRect[] = turned.nodes.map((node) => ({
      x: node.x,
      y: node.y,
      width: node.length,
      height: TASK_METRICS.nodeW,
    }))
    const turnedBacks = turned.edges.filter((edge) => edge.back)
    for (const edge of turnedBacks) {
      expect(edge.labelBox).not.toBeNull()
      for (const card of turnedCards) {
        expect(rectsOverlap(edge.labelBox!, card, 8)).toBe(false)
      }
    }
    expect(rectsOverlap(turnedBacks[0]!.labelBox!, turnedBacks[1]!.labelBox!, 8)).toBe(false)
  })
})
