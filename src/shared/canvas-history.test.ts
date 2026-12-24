import { describe, expect, it } from 'vitest'
import { applyCanvasOps, type CanvasDoc, type CanvasOp, type CanvasPage } from './canvas-doc'
import { CanvasHistory, CanvasSaveTracker } from './canvas-history'

function page(id: string, x: number, y: number): CanvasPage {
  return {
    id,
    canvas: 'c1',
    file: `${id}.html`,
    name: id.toUpperCase(),
    x,
    y,
    width: 400,
    height: 800,
    locked: false,
  }
}

describe('CanvasHistory', () => {
  it('clears canRedo after redoing the last undone step', () => {
    const history = new CanvasHistory()
    const undoOp: CanvasOp[] = [{ op: 'set', id: 'a', key: 'x', value: 0 }]
    const redoOp: CanvasOp[] = [{ op: 'set', id: 'a', key: 'x', value: 100 }]
    history.push(undoOp, redoOp)
    expect(history.counts()).toEqual({ undo: 1, redo: 0 })

    expect(history.undo()?.undo).toEqual(undoOp)
    expect(history.counts()).toEqual({ undo: 0, redo: 1 })

    expect(history.redo()?.redo).toEqual(redoOp)
    // Redo stack is now empty while undo stack has 1 entry.
    expect(history.counts()).toEqual({ undo: 1, redo: 0 })
    expect(history.redo()).toBeNull()
  })

  it('undoes a specific deletion even after later edits on other frames', () => {
    let doc: CanvasDoc = {
      format: 1,
      canvases: [{ id: 'c1', name: 'Main' }],
      pages: [page('a', 0, 0), page('b', 500, 0)],
      notes: [],
    }
    const history = new CanvasHistory()

    // Step 1: delete B.
    const removedB = doc.pages[1]!
    const deleteB: CanvasOp[] = [{ op: 'remove', id: 'b' }]
    const restoreB: CanvasOp[] = [
      { op: 'add', object: { type: 'page', ...removedB } },
      { op: 'order', id: 'b', index: 1 },
    ]
    const deleteStep = history.push(restoreB, deleteB)
    doc = applyCanvasOps(doc, deleteB)
    expect(doc.pages.map((p) => p.id)).toEqual(['a'])

    // Step 2: move A to x = 220.
    const moveA: CanvasOp[] = [{ op: 'set', id: 'a', key: 'x', value: 220 }]
    const unmoveA: CanvasOp[] = [{ op: 'set', id: 'a', key: 'x', value: 0 }]
    history.push(unmoveA, moveA)
    doc = applyCanvasOps(doc, moveA)
    expect(doc.pages[0]?.x).toBe(220)

    // Clicking Undo on the delete toast undoes ONLY the deletion of B, keeping A moved.
    const undone = history.undoStep(deleteStep.id)
    expect(undone).not.toBeNull()
    expect(undone?.top).toBe(false)
    doc = applyCanvasOps(doc, undone!.step.undo)
    expect(doc.pages.map((p) => p.id)).toEqual(['a', 'b'])
    expect(doc.pages.find((p) => p.id === 'a')?.x).toBe(220)
    expect(doc.pages.find((p) => p.id === 'b')?.x).toBe(500)

    // Subsequent Cmd+Z steps back through moving A, leaving B restored.
    expect(history.has(deleteStep.id)).toBe(false)
    const nextUndo = history.undo()
    expect(nextUndo?.undo).toEqual(unmoveA)
    doc = applyCanvasOps(doc, nextUndo!.undo)
    expect(doc.pages.map((p) => p.id)).toEqual(['a', 'b'])
    expect(doc.pages.find((p) => p.id === 'a')?.x).toBe(0)
    expect(history.counts()).toEqual({ undo: 0, redo: 1 })
  })

  it('recognizes when a deletion was already undone by Cmd+Z so its toast can dismiss', () => {
    const history = new CanvasHistory()
    const deleteStep = history.push(
      [{ op: 'add', object: { type: 'page', ...page('b', 500, 0) } }],
      [{ op: 'remove', id: 'b' }],
    )
    expect(history.has(deleteStep.id)).toBe(true)

    const popped = history.undo()
    expect(popped?.id).toBe(deleteStep.id)
    expect(history.has(deleteStep.id)).toBe(false)
    // Clicking a stale toast button after Cmd+Z is a no-op.
    expect(history.undoStep(deleteStep.id)).toBeNull()
  })
})

describe('CanvasSaveTracker', () => {
  it('does not show saved when an agent version arrives before the user ops save', () => {
    const tracker = new CanvasSaveTracker()
    tracker.setVersion(1)

    expect(tracker.onSend(1, 'edit')).toEqual({ state: 'pending' })
    tracker.onAck(1, 10)
    expect(tracker.isPending()).toBe(true)

    // Agent lands v2 while user's move (seq 10) is still pending: host sends doc without savedSeq.
    expect(tracker.onHostEvent({ version: 2 })).toBeNull()
    expect(tracker.isPending()).toBe(true)

    // Host later flushes seq 10 as v3: now transition to saved v3.
    expect(tracker.onHostEvent({ savedSeq: 10, savedVersion: 3, version: 3 })).toEqual({
      state: 'saved',
      version: 3,
      edits: 1,
    })
    expect(tracker.isPending()).toBe(false)
  })

  it('stays pending when an older savedSeq lands while a newer local edit is still unsaved', () => {
    const tracker = new CanvasSaveTracker()
    tracker.setVersion(1)

    tracker.onSend(1, 'edit')
    tracker.onAck(1, 10)
    tracker.onSend(2, 'edit')
    // ClientSeq 2 is still in flight when seq 10 saves as v2.
    expect(tracker.onHostEvent({ savedSeq: 10, savedVersion: 2, version: 2 })).toBeNull()
    expect(tracker.isPending()).toBe(true)

    tracker.onAck(2, 11)
    // Stale savedSeq 10 still cannot clear seq 11.
    expect(tracker.onHostEvent({ savedSeq: 10, savedVersion: 2, version: 2 })).toBeNull()
    expect(tracker.onHostEvent({ savedSeq: 11, savedVersion: 3, version: 3 })).toEqual({
      state: 'saved',
      version: 3,
      edits: 2,
    })
  })

  it('clears to idle when pending ops cancel back to base without writing a version', () => {
    const tracker = new CanvasSaveTracker()
    tracker.setVersion(4)

    tracker.onSend(1, 'edit')
    tracker.onAck(1, 20)
    tracker.onSend(2, 'undo')
    tracker.onAck(2, 21)

    expect(tracker.onHostEvent({ savedSeq: 21, savedVersion: null, version: 4 })).toEqual({
      state: 'idle',
    })
    expect(tracker.isPending()).toBe(false)
  })
})
