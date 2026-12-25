import { describe, expect, it } from 'vitest'
import { diagramText, type Diagram } from './format'
import { DiagramHistory, DiagramSaveTracker } from './history'

function doc(nodes: { id: string; text: string; x?: number }[]): Diagram {
  return {
    pages: [
      {
        id: 'p1',
        name: 'Flow',
        direction: 'right',
        nodes: nodes.map((n, i) => ({
          id: n.id,
          shape: 'step',
          text: n.text,
          x: n.x ?? i * 200,
          y: 0,
          w: 148,
          h: 52,
        })),
        edges: [],
      },
    ],
  }
}

describe('DiagramHistory', () => {
  it('steps through undo and redo cleanly and clears redo on a new edit', () => {
    const history = new DiagramHistory()
    const d0 = doc([{ id: 'a', text: 'A' }])
    const d1 = doc([{ id: 'a', text: 'A1' }])
    const d2 = doc([{ id: 'a', text: 'A2' }])

    history.push(d0, d1, 'p1')
    history.push(d1, d2, 'p1')
    expect(history.counts()).toEqual({ undo: 2, redo: 0 })

    const u1 = history.undo(d2)
    expect(u1?.next).toEqual(d1)
    expect(history.counts()).toEqual({ undo: 1, redo: 1 })

    const r1 = history.redo(u1!.next)
    expect(r1?.next).toEqual(d2)
    expect(history.counts()).toEqual({ undo: 2, redo: 0 })

    const u2 = history.undo(d2)
    history.push(u2!.next, doc([{ id: 'a', text: 'Branch' }]), 'p1')
    expect(history.counts()).toEqual({ undo: 2, redo: 0 })
  })

  it('targets a specific delete step from a toast even after later edits', () => {
    const history = new DiagramHistory()
    const d0 = doc([
      { id: 'a', text: 'A', x: 0 },
      { id: 'b', text: 'B', x: 200 },
    ])
    const dAfterDelete = doc([{ id: 'a', text: 'A', x: 0 }])
    const dAfterMove = doc([{ id: 'a', text: 'A', x: 120 }])

    const delStep = history.push(d0, dAfterDelete, 'p1', 'delete')
    history.push(dAfterDelete, dAfterMove, 'p1', 'edit')

    const undone = history.undoStep(delStep.id, dAfterMove)
    expect(undone).not.toBeNull()
    expect(undone!.top).toBe(false)
    expect(undone!.next.pages[0]!.nodes.map((n) => n.id).toSorted()).toEqual(['a', 'b'])
    expect(undone!.next.pages[0]!.nodes.find((n) => n.id === 'a')?.x).toBe(120)
    expect(history.has(delStep.id)).toBe(false)
  })

  it('keeps an agent edit on another node when undoing the top-of-stack step', () => {
    const history = new DiagramHistory()
    const d0 = doc([
      { id: 'b', text: 'Approve the refund', x: 0 },
      { id: 'd', text: 'Sign', x: 200 },
    ])
    const dUserMoved = doc([
      { id: 'b', text: 'Approve the refund', x: 0 },
      { id: 'd', text: 'Sign', x: 360 },
    ])
    const dAgentEdited = doc([
      { id: 'b', text: 'Approve and log it', x: 0 },
      { id: 'd', text: 'Sign', x: 360 },
    ])

    const step = history.push(d0, dUserMoved, 'p1')
    const undone = history.undoStep(step.id, dAgentEdited)
    expect(undone).not.toBeNull()
    expect(undone!.next.pages[0]!.nodes.find((n) => n.id === 'd')?.x).toBe(200)
    expect(undone!.next.pages[0]!.nodes.find((n) => n.id === 'b')?.text).toBe('Approve and log it')
  })
})

describe('DiagramSaveTracker', () => {
  it('returns to idle without writing when undone back to base, and ignores unrelated agent versions', () => {
    const tracker = new DiagramSaveTracker()
    const d0 = doc([{ id: 'a', text: 'A' }])
    const d1 = doc([{ id: 'a', text: 'A edited' }])
    const dAgent = doc([
      { id: 'a', text: 'A' },
      { id: 'b', text: 'B by agent' },
    ])

    tracker.syncServer(1, d0)
    expect(tracker.onEdit(d1, 'edit')).toEqual({ state: 'pending' })
    expect(tracker.isPending()).toBe(true)

    // Undoing back to d0 before save cancels pending state so no empty version is created.
    expect(tracker.onEdit(d0, 'undo')).toEqual({ state: 'idle' })
    expect(tracker.isPending()).toBe(false)

    // Edit again; agent lands v2 before user saves -> tracker must NOT claim user saved as v2.
    expect(tracker.onEdit(d1, 'edit')).toEqual({ state: 'pending' })
    tracker.syncServer(2, dAgent)
    expect(tracker.isPending()).toBe(true)

    // Now user's save lands as v3.
    const dMerged = doc([
      { id: 'a', text: 'A edited' },
      { id: 'b', text: 'B by agent' },
    ])
    tracker.onSaveStart()
    expect(tracker.onSaveResult({ version: 3, text: diagramText(dMerged) }, dMerged)).toEqual({
      state: 'saved',
      version: 3,
      edits: 1,
    })
    expect(tracker.isPending()).toBe(false)
  })
})
