import { describe, expect, it } from 'vitest'
import { drawPage } from './drawing'
import { diagramText, type Diagram, type DiagramPage, edgeKeys, isPlaced } from './format'
import { DiagramHistory } from './history'
import { mergeDiagrams } from './merge'
import {
  addConnectedNode,
  addNodeAt,
  affectedEdgesForDrag,
  alignNodes,
  changeNodeShape,
  connectNodes,
  deleteSelection,
  duplicateNodes,
  fastDrawEdge,
  moveNodes,
  recolorNodes,
  resizeNode,
  reverseEdge,
  rewireEdge,
  tidyPage,
  updateEdge,
  updateNodeText,
} from './ops'
import { buildDiagramTemplate, DIAGRAM_TEMPLATE_IDS, type DiagramTemplateWords } from './templates'
import { placeDiagram } from './update'

const WORDS: DiagramTemplateWords = {
  flow: {
    start: 'Start',
    step: 'Step',
    check: 'Check?',
    done: 'Done',
    revise: 'Revise',
    yes: 'Yes',
    no: 'No',
  },
  lane: {
    requester: 'Requester',
    handler: 'Handler',
    reviewer: 'Reviewer',
    submit: 'Submit',
    handle: 'Handle',
    approve: 'Approve?',
    done: 'Done',
    pass: 'Pass',
    return: 'Return',
  },
  mind: {
    topic: 'Topic',
    first: 'First',
    second: 'Second',
    third: 'Third',
    detail1: 'Detail 1',
    detail2: 'Detail 2',
  },
  arch: {
    client: 'Client',
    gateway: 'Gateway',
    serviceA: 'Service A',
    serviceB: 'Service B',
    database: 'Database',
  },
}

describe('diagram editing ops', () => {
  it('chains connected nodes without overlapping and bridges single-node deletion', () => {
    let page: DiagramPage = { id: 'p1', name: 'Flow', direction: 'right', nodes: [], edges: [] }
    const first = addNodeAt(page, 'start-end', 'Start', { center: { x: 100, y: 100 } })
    page = first.page
    const second = addConnectedNode(page, first.node.id, 'right', 'step', 'Build')!
    page = second.page
    const third = addConnectedNode(page, second.node.id, 'right', 'start-end', 'Ship')!
    page = third.page

    expect(page.nodes).toHaveLength(3)
    expect(page.edges).toHaveLength(2)
    expect(third.node.x).toBeGreaterThan(second.node.x + second.node.w)

    // Deleting the middle node bridges Start -> Ship.
    const removed = deleteSelection(page, [second.node.id], [])
    expect(removed.removedNodes).toBe(1)
    expect(removed.page.nodes.map((n) => n.id)).toEqual([first.node.id, third.node.id])
    expect(removed.page.edges).toEqual([
      expect.objectContaining({ from: first.node.id, to: third.node.id }),
    ])
  })

  it('grows node height for multi-line pasted text and removes empty text nodes', () => {
    const start = addNodeAt({ id: 'p1', name: 'P', nodes: [], edges: [] }, 'step', 'Short', {
      center: { x: 100, y: 100 },
    })
    const grown = updateNodeText(
      start.page,
      start.node.id,
      'Line 1\nLine 2\nLine 3\nLine 4\nLine 5',
    )
    expect(grown.removed).toBe(false)
    expect(grown.page.nodes[0]!.h!).toBeGreaterThan(start.node.h)

    const loose = addNodeAt(grown.page, 'text', 'Note', { center: { x: 300, y: 100 } })
    const cleared = updateNodeText(loose.page, loose.node.id, '   ')
    expect(cleared.removed).toBe(true)
    expect(cleared.page.nodes.some((n) => n.id === loose.node.id)).toBe(false)
  })

  it('keeps nodes inside their own lanes after tidying and carries children when moving a lane', () => {
    const lanePage = buildDiagramTemplate('lane', 'p1', 'Lanes', WORDS)
    // Scatter nodes slightly within their own lanes, then tidy.
    const moved = moveNodes(lanePage, ['n2'], 40, -15)
    expect(moved.nodes.find((n) => n.id === 'n2')?.lane).toBe('l2')

    const tidied = tidyPage(moved)
    for (const id of ['n1', 'n2', 'n3', 'n4']) {
      const node = tidied.nodes.find((n) => n.id === id)!
      const lane = tidied.nodes.find((n) => n.id === node.lane)!
      expect(isPlaced(node) && isPlaced(lane)).toBe(true)
      expect(node.y).toBeGreaterThanOrEqual(lane.y)
      expect(node.y + node.h).toBeLessThanOrEqual(lane.y + lane.h)
    }

    // Moving lane l1 carries n1 and n4 with it.
    const shifted = moveNodes(tidied, ['l1'], 0, 50)
    expect(shifted.nodes.find((n) => n.id === 'n1')!.y).toBe(
      tidied.nodes.find((n) => n.id === 'n1')!.y + 50,
    )
    expect(shifted.nodes.find((n) => n.id === 'n4')!.y).toBe(
      tidied.nodes.find((n) => n.id === 'n4')!.y + 50,
    )
  })

  it('supports shape change, color, resize, duplicate, align, and edge editing', () => {
    let page = buildDiagramTemplate('flow', 'p1', 'Flow', WORDS)
    page = changeNodeShape(page, 'n2', 'data')
    expect(page.nodes.find((n) => n.id === 'n2')?.shape).toBe('data')

    page = recolorNodes(page, ['n2', 'n5'], 'violet')
    expect(page.nodes.find((n) => n.id === 'n2')?.color).toBe('violet')
    expect(page.nodes.find((n) => n.id === 'n5')?.color).toBe('violet')

    page = resizeNode(page, 'n2', { x: 10, y: 90, w: 201, h: 77 })
    expect(page.nodes.find((n) => n.id === 'n2')).toMatchObject({ w: 200, h: 76 })

    const dup = duplicateNodes(page, ['n2', 'n3'])
    expect(dup.createdIds).toHaveLength(2)
    expect(dup.page.edges.length).toBe(page.edges.length + 1)

    const aligned = alignNodes(dup.page, ['n2', 'n5'], 'top')
    expect(aligned.nodes.find((n) => n.id === 'n5')!.y).toBe(
      aligned.nodes.find((n) => n.id === 'n2')!.y,
    )

    const key = edgeKeys(page.edges)[0]!
    page = updateEdge(page, key, { text: 'next', route: 'curve', dashed: true, arrow: 'both' })
    expect(page.edges[0]).toMatchObject({
      text: 'next',
      route: 'curve',
      dashed: true,
      arrow: 'both',
    })

    const rev = reverseEdge(page, key)
    expect(rev.page.edges[0]).toMatchObject({ from: 'n2', to: 'n1' })

    const rew = rewireEdge(rev.page, rev.edgeKey, 'to', 'n5', 'top')
    expect(rew).not.toBeNull()
    expect(rew!.page.edges[0]).toMatchObject({ to: 'n5', toSide: 'top' })

    expect(connectNodes(page, 'n1', 'n2')).toBeNull() // duplicate ignored
    expect(connectNodes(page, 'n1', 'n5')).not.toBeNull()
  })

  it('builds all four starter templates cleanly and fast-routes only affected edges on 100 nodes', () => {
    for (const id of DIAGRAM_TEMPLATE_IDS) {
      const tpl = buildDiagramTemplate(id, 'p1', id, WORDS)
      expect(tpl.nodes.length).toBeGreaterThanOrEqual(5)
      expect(drawPage(tpl).edges.length).toBe(tpl.edges.length)
    }

    // 100-node page: moving 1 node only touches its incident edges in fast drag mode.
    const nodes = Array.from({ length: 100 }, (_, i) => ({
      id: `n${i}`,
      shape: 'step' as const,
      text: `Step ${i}`,
      x: (i % 10) * 200,
      y: Math.floor(i / 10) * 110,
      w: 148,
      h: 52,
    }))
    const edges = Array.from({ length: 99 }, (_, i) => ({ from: `n${i}`, to: `n${i + 1}` }))
    const drawing = drawPage({ id: 'big', name: 'Big', direction: 'right', nodes, edges })
    const moving = new Set(['n50'])
    const touched = affectedEdgesForDrag(drawing, moving, [
      { x: nodes[50]!.x + 12, y: nodes[50]!.y + 12, w: 148, h: 52 },
    ])
    expect(touched.length).toBeLessThan(8)
    const fast = fastDrawEdge(touched[0]!.key, touched[0]!.edge, nodes[49]!, {
      ...nodes[50]!,
      x: nodes[50]!.x + 12,
    })
    expect(fast.line).toMatch(/^M/)
  })

  it('three-way merges concurrent node moves, rewords, additions, and edges without moving user nodes', () => {
    const ancestor: Diagram = {
      pages: [
        {
          id: 'p1',
          name: 'Flow',
          direction: 'right',
          nodes: [
            { id: 'a', shape: 'step', text: 'A', x: 0, y: 0, w: 148, h: 52 },
            { id: 'b', shape: 'step', text: 'B', x: 220, y: 0, w: 148, h: 52 },
          ],
          edges: [{ from: 'a', to: 'b' }],
        },
      ],
    }
    const head: Diagram = {
      pages: [
        {
          ...ancestor.pages[0]!,
          nodes: [
            { id: 'a', shape: 'step', text: 'A', color: 'blue', x: 40, y: 120, w: 148, h: 52 },
            { id: 'b', shape: 'step', text: 'B', x: 220, y: 0, w: 148, h: 52 },
            {
              id: 'u',
              shape: 'note',
              text: 'User note',
              color: 'amber',
              x: 40,
              y: 220,
              w: 168,
              h: 76,
            },
          ],
          edges: [{ from: 'a', to: 'b' }],
        },
      ],
    }
    const agent: Diagram = {
      pages: [
        {
          ...ancestor.pages[0]!,
          nodes: [
            { id: 'a', shape: 'step', text: 'A' },
            { id: 'b', shape: 'step', text: 'B updated' },
            { id: 'c', shape: 'step', text: 'C added' },
          ],
          edges: [
            { from: 'a', to: 'b' },
            { from: 'b', to: 'c' },
          ],
        },
      ],
    }

    const merged = placeDiagram(mergeDiagrams(ancestor, head, agent, 'incoming'), head)
    const p = merged.pages[0]!
    expect(p.nodes.map((n) => n.id)).toEqual(['a', 'b', 'u', 'c'])
    expect(p.nodes.find((n) => n.id === 'a')).toMatchObject({ x: 40, y: 120, color: 'blue' })
    expect(p.nodes.find((n) => n.id === 'b')).toMatchObject({ x: 220, y: 0, text: 'B updated' })
    expect(p.nodes.find((n) => n.id === 'u')).toMatchObject({ x: 40, y: 220, text: 'User note' })
    expect(isPlaced(p.nodes.find((n) => n.id === 'c')!)).toBe(true)
    expect(p.edges).toHaveLength(2)
  })

  it('refuses rewiring an edge onto an already-connected target or itself, while allowing new targets and re-siding', () => {
    const page: DiagramPage = {
      id: 'p1',
      name: 'Branch',
      direction: 'down',
      nodes: [
        { id: 'a', shape: 'step', text: 'A', x: 0, y: 0, w: 148, h: 52 },
        { id: 'b', shape: 'step', text: 'B', x: 0, y: 100, w: 148, h: 52 },
        { id: 'c', shape: 'step', text: 'C', x: 0, y: 200, w: 148, h: 52 },
        { id: 'd', shape: 'step', text: 'D', x: 200, y: 200, w: 148, h: 52 },
      ],
      edges: [
        { from: 'a', to: 'b' },
        { from: 'b', to: 'c' },
        { from: 'b', to: 'd' },
      ],
    }

    // Rewiring `b -> d` to `c` would duplicate `b -> c` -> refused (null).
    expect(rewireEdge(page, 'b>d#0', 'to', 'c', 'top')).toBeNull()
    // Rewiring `b -> d` to `b` would create a self-loop -> refused (null).
    expect(rewireEdge(page, 'b>d#0', 'to', 'b', 'top')).toBeNull()
    // Rewiring `b -> d` onto a different side of `d` is allowed.
    const resided = rewireEdge(page, 'b>d#0', 'to', 'd', 'left')
    expect(resided).not.toBeNull()
    expect(resided!.page.edges[2]).toMatchObject({ from: 'b', to: 'd', toSide: 'left' })
    // Rewiring `b -> d` onto unconnected `a` succeeds cleanly.
    const moved = rewireEdge(page, 'b>d#0', 'to', 'a', 'right')
    expect(moved).not.toBeNull()
    expect(moved!.edgeKey).toBe('b>a#0')
    expect(moved!.page.edges.some((e) => e.from === 'b' && e.to === 'a')).toBe(true)
    expect(moved!.page.edges.some((e) => e.from === 'b' && e.to === 'd')).toBe(false)
  })

  it('three-way merges parallel edges by identity without resurrecting deletions or dropping edits', () => {
    const make = (edges: DiagramPage['edges']): Diagram => ({
      pages: [
        {
          id: 'p1',
          name: 'Parallel',
          direction: 'right',
          nodes: [
            { id: 'a', shape: 'step', text: 'A', x: 0, y: 0, w: 148, h: 52 },
            { id: 'b', shape: 'step', text: 'B', x: 240, y: 0, w: 148, h: 52 },
          ],
          edges,
        },
      ],
    })

    // Without explicit ids: head deletes "x", incoming edits "y" -> "y2".
    const base = make([
      { from: 'a', to: 'b', text: 'x' },
      { from: 'a', to: 'b', text: 'y' },
    ])
    const headDeletedX = make([{ from: 'a', to: 'b', text: 'y' }])
    const incomingEditedY = make([
      { from: 'a', to: 'b', text: 'x' },
      { from: 'a', to: 'b', text: 'y2' },
    ])
    const delPlusEdit = mergeDiagrams(base, headDeletedX, incomingEditedY, 'incoming')
    expect(delPlusEdit.pages[0]!.edges).toEqual([{ from: 'a', to: 'b', text: 'y2' }])

    // Reordering parallel edges on one side does not drop an edit on the other side.
    const headEditedX = make([
      { from: 'a', to: 'b', text: 'x2' },
      { from: 'a', to: 'b', text: 'y' },
    ])
    const incomingReordered = make([
      { from: 'a', to: 'b', text: 'y' },
      { from: 'a', to: 'b', text: 'x' },
    ])
    const reorderPlusEdit = mergeDiagrams(base, headEditedX, incomingReordered, 'incoming')
    expect(reorderPlusEdit.pages[0]!.edges).toEqual([
      { from: 'a', to: 'b', text: 'x2' },
      { from: 'a', to: 'b', text: 'y' },
    ])

    // Both sides edit different parallel edges: both edits survive.
    const disjointEdits = mergeDiagrams(base, headEditedX, incomingEditedY, 'incoming')
    expect(disjointEdits.pages[0]!.edges).toEqual([
      { from: 'a', to: 'b', text: 'x2' },
      { from: 'a', to: 'b', text: 'y2' },
    ])

    // Two identical parallel edges: deleting one on either side leaves exactly one edge.
    const identicalBase = make([
      { from: 'a', to: 'b' },
      { from: 'a', to: 'b' },
    ])
    const oneLeft = make([{ from: 'a', to: 'b' }])
    expect(
      mergeDiagrams(identicalBase, oneLeft, identicalBase, 'incoming').pages[0]!.edges,
    ).toEqual([{ from: 'a', to: 'b' }])
    expect(
      mergeDiagrams(identicalBase, identicalBase, oneLeft, 'incoming').pages[0]!.edges,
    ).toEqual([{ from: 'a', to: 'b' }])

    // Both sides edit parallel edges between the same endpoints with no shared distinguishing
    // field: keep both edits rather than dropping one.
    const headReplaced = make([{ from: 'a', to: 'b', text: 'head-only' }])
    const incomingReplaced = make([{ from: 'a', to: 'b', text: 'incoming-only' }])
    expect(mergeDiagrams(base, headReplaced, incomingReplaced, 'incoming').pages[0]!.edges).toEqual(
      [
        { from: 'a', to: 'b', text: 'head-only' },
        { from: 'a', to: 'b', text: 'incoming-only' },
      ],
    )

    // Both sides edit an edge that shares a distinguishing field (label): merge into one edge.
    const headDashedX = make([
      { from: 'a', to: 'b', text: 'x', dashed: true },
      { from: 'a', to: 'b', text: 'y' },
    ])
    const incomingBlueX = make([
      { from: 'a', to: 'b', text: 'x', color: 'blue' },
      { from: 'a', to: 'b', text: 'y' },
    ])
    expect(mergeDiagrams(base, headDashedX, incomingBlueX, 'incoming').pages[0]!.edges).toEqual([
      { from: 'a', to: 'b', text: 'x', dashed: true, color: 'blue' },
      { from: 'a', to: 'b', text: 'y' },
    ])

    // Merged, undone, and duplicated diagrams serialize only existing edge fields (no extra keys).
    const allowedEdgeFields = new Set([
      'from',
      'to',
      'text',
      'route',
      'dashed',
      'arrow',
      'color',
      'fromSide',
      'toSide',
    ])
    const assertExistingEdgeFields = (diagram: Diagram): void => {
      const raw = JSON.parse(diagramText(diagram)) as {
        pages: { edges: Record<string, unknown>[] }[]
      }
      for (const page of raw.pages) {
        for (const edge of page.edges) {
          for (const key of Object.keys(edge)) {
            expect(allowedEdgeFields.has(key)).toBe(true)
          }
        }
      }
    }

    const placedMerged = placeDiagram(disjointEdits, base)
    assertExistingEdgeFields(placedMerged)

    const dup = duplicateNodes(placedMerged.pages[0]!, ['a', 'b'])
    const dupDiagram: Diagram = { pages: [dup.page] }
    assertExistingEdgeFields(dupDiagram)

    const history = new DiagramHistory()
    const deletedPage = deleteSelection(placedMerged.pages[0]!, ['b'], []).page
    const dAfterDelete: Diagram = { pages: [deletedPage] }
    const delStep = history.push(placedMerged, dAfterDelete, 'p1', 'delete')
    const dupAfterDel = duplicateNodes(deletedPage, ['a']).page
    const dAfterDup: Diagram = { pages: [dupAfterDel] }
    history.push(dAfterDelete, dAfterDup, 'p1', 'edit')
    const undone = history.undoStep(delStep.id, dAfterDup)!
    assertExistingEdgeFields(undone.next)
  })
})
