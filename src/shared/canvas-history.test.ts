import { describe, expect, it } from 'vitest'
import {
  applyCanvasOps,
  parseCanvasDoc,
  stringifyCanvasDoc,
  type CanvasDoc,
  type CanvasNote,
  type CanvasOp,
  type CanvasPage,
} from './canvas-doc'
import { CanvasHistory, CanvasSaveTracker, inverseOps } from './canvas-history'

function page(id: string, x: number, y: number, canvas = 'c1'): CanvasPage {
  return {
    id,
    canvas,
    file: `${id}.html`,
    name: id.toUpperCase(),
    x,
    y,
    width: 400,
    height: 800,
    locked: false,
  }
}

function sticky(id: string, x: number, canvas = 'c1'): CanvasNote {
  return {
    id,
    canvas,
    kind: 'sticky',
    color: 'yellow',
    locked: false,
    by: null,
    x,
    y: 0,
    width: 200,
    text: id,
    done: false,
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

  it('preserves original frame order when undoing an older deletion before a newer deletion', () => {
    let doc: CanvasDoc = {
      format: 1,
      canvases: [{ id: 'c1', name: 'Main' }],
      pages: [page('a', 0, 0), page('b', 400, 0), page('c', 800, 0)],
      notes: [],
    }
    const history = new CanvasHistory()

    // Delete A (index 0) -> [b, c]
    const removedA = doc.pages[0]!
    const stepA = history.push(
      [
        { op: 'add', object: { type: 'page', ...removedA } },
        { op: 'order', id: 'a', index: 0 },
      ],
      [{ op: 'remove', id: 'a' }],
    )
    doc = applyCanvasOps(doc, stepA.redo)
    expect(doc.pages.map((p) => p.id)).toEqual(['b', 'c'])

    // Delete B (index 0 after A is gone) -> [c]
    const removedB = doc.pages[0]!
    const stepB = history.push(
      [
        { op: 'add', object: { type: 'page', ...removedB } },
        { op: 'order', id: 'b', index: 0 },
      ],
      [{ op: 'remove', id: 'b' }],
    )
    doc = applyCanvasOps(doc, stepB.redo)
    expect(doc.pages.map((p) => p.id)).toEqual(['c'])

    // Undo the older deletion (A) first via targeted undo, then undo B via top-of-stack undo.
    const undoA = history.undoStep(stepA.id)!
    doc = applyCanvasOps(doc, undoA.step.undo)
    expect(doc.pages.map((p) => p.id)).toEqual(['a', 'c'])

    const undoB = history.undo()!
    doc = applyCanvasOps(doc, undoB.undo)
    expect(doc.pages.map((p) => p.id)).toEqual(['a', 'b', 'c'])
  })

  it('preserves original frame order when undoing a later-position deletion while an earlier-position deletion remains', () => {
    let doc: CanvasDoc = {
      format: 1,
      canvases: [{ id: 'c1', name: 'Main' }],
      pages: [page('a', 0, 0), page('b', 400, 0), page('c', 800, 0)],
      notes: [],
    }
    const history = new CanvasHistory()

    // Delete B (index 1) -> [a, c]
    const removedB = doc.pages[1]!
    const stepB = history.push(
      [
        { op: 'add', object: { type: 'page', ...removedB } },
        { op: 'order', id: 'b', index: 1 },
      ],
      [{ op: 'remove', id: 'b' }],
    )
    doc = applyCanvasOps(doc, stepB.redo)

    // Delete A (index 0) -> [c]
    const removedA = doc.pages[0]!
    const stepA = history.push(
      [
        { op: 'add', object: { type: 'page', ...removedA } },
        { op: 'order', id: 'a', index: 0 },
      ],
      [{ op: 'remove', id: 'a' }],
    )
    doc = applyCanvasOps(doc, stepA.redo)

    // Undo the older deletion (B) first while A is still deleted -> [b, c], then undo A -> [a, b, c].
    const undoB = history.undoStep(stepB.id)!
    doc = applyCanvasOps(doc, undoB.step.undo)
    expect(doc.pages.map((p) => p.id)).toEqual(['b', 'c'])

    const undoA = history.undo()!
    doc = applyCanvasOps(doc, undoA.undo)
    expect(doc.pages.map((p) => p.id)).toEqual(['a', 'b', 'c'])
  })

  it('restores original order across 4 frames for every undo sequence and redo cycle', () => {
    const sequences: Array<{
      deleteOrder: string[]
      undoOrder: Array<'top' | string>
    }> = [
      { deleteOrder: ['a', 'b', 'c'], undoOrder: ['a', 'b', 'c'] },
      { deleteOrder: ['a', 'b', 'c'], undoOrder: ['a', 'top', 'top'] },
      { deleteOrder: ['a', 'b', 'c'], undoOrder: ['b', 'a', 'top'] },
      { deleteOrder: ['c', 'b', 'a'], undoOrder: ['c', 'b', 'a'] },
      { deleteOrder: ['b', 'a', 'c'], undoOrder: ['b', 'top', 'top'] },
      { deleteOrder: ['b', 'a', 'c'], undoOrder: ['b', 'a', 'top'] },
      { deleteOrder: ['a', 'b', 'c', 'd'], undoOrder: ['a', 'c', 'd', 'b'] },
    ]

    for (const withDoc of [false, true]) {
      for (const { deleteOrder, undoOrder } of sequences) {
        let doc: CanvasDoc = {
          format: 1,
          canvases: [{ id: 'c1', name: 'Main' }],
          pages: [page('a', 0, 0), page('b', 400, 0), page('c', 800, 0), page('d', 1200, 0)],
          notes: [],
        }
        const history = new CanvasHistory()
        if (withDoc) history.syncDoc(doc)
        const stepById = new Map<string, number>()

        for (const id of deleteOrder) {
          const ops: CanvasOp[] = [{ op: 'remove', id }]
          const step = history.push(inverseOps(doc, ops), ops, withDoc ? doc : undefined)
          stepById.set(id, step.id)
          doc = applyCanvasOps(doc, ops)
          if (withDoc) history.syncDoc(doc)
        }

        let redoCount = 0
        for (const pick of undoOrder) {
          if (pick === 'top') {
            const step = history.undo(withDoc ? doc : undefined)!
            doc = applyCanvasOps(doc, step.undo)
            redoCount += 1
          } else {
            const entry = history.undoStep(stepById.get(pick)!, withDoc ? doc : undefined)!
            doc = applyCanvasOps(doc, entry.step.undo)
            if (entry.top) redoCount += 1
          }
          if (withDoc) history.syncDoc(doc)
        }
        expect(doc.pages.map((p) => p.id)).toEqual(['a', 'b', 'c', 'd'])

        // Redoing every undoable step and undoing them again preserves exact order.
        for (let i = 0; i < redoCount; i++) {
          const step = history.redo(withDoc ? doc : undefined)!
          doc = applyCanvasOps(doc, step.redo)
          if (withDoc) history.syncDoc(doc)
        }
        for (let i = 0; i < redoCount; i++) {
          const step = history.undo(withDoc ? doc : undefined)!
          doc = applyCanvasOps(doc, step.undo)
          if (withDoc) history.syncDoc(doc)
        }
        expect(doc.pages.map((p) => p.id)).toEqual(['a', 'b', 'c', 'd'])
      }
    }
  })

  it('preserves order for multi-frame deletion steps undone out of order', () => {
    for (const batch of [
      ['a', 'c'],
      ['c', 'a'],
    ]) {
      for (const withDoc of [false, true]) {
        let doc: CanvasDoc = {
          format: 1,
          canvases: [{ id: 'c1', name: 'Main' }],
          pages: [page('a', 0, 0), page('b', 400, 0), page('c', 800, 0), page('d', 1200, 0)],
          notes: [],
        }
        const history = new CanvasHistory()
        if (withDoc) history.syncDoc(doc)

        const delAC: CanvasOp[] = batch.map((id) => ({ op: 'remove', id }))
        const stepAC = history.push(inverseOps(doc, delAC), delAC, withDoc ? doc : undefined)
        doc = applyCanvasOps(doc, delAC)
        if (withDoc) history.syncDoc(doc)

        const delB: CanvasOp[] = [{ op: 'remove', id: 'b' }]
        history.push(inverseOps(doc, delB), delB, withDoc ? doc : undefined)
        doc = applyCanvasOps(doc, delB)
        if (withDoc) history.syncDoc(doc)

        const undoAC = history.undoStep(stepAC.id, withDoc ? doc : undefined)!
        doc = applyCanvasOps(doc, undoAC.step.undo)
        if (withDoc) history.syncDoc(doc)
        expect(doc.pages.map((p) => p.id)).toEqual(['a', 'c', 'd'])

        const undoB = history.undo(withDoc ? doc : undefined)!
        doc = applyCanvasOps(doc, undoB.undo)
        expect(doc.pages.map((p) => p.id)).toEqual(['a', 'b', 'c', 'd'])
      }
    }
  })

  it('preserves restore order across collaborative remote and agent edits', () => {
    // 1. Agent inserts a new frame at index 0 while B is deleted.
    let doc: CanvasDoc = {
      format: 1,
      canvases: [{ id: 'c1', name: 'Main' }],
      pages: [page('a', 0, 0), page('b', 400, 0), page('c', 800, 0)],
      notes: [],
    }
    const history = new CanvasHistory()
    history.syncDoc(doc)

    const delB: CanvasOp[] = [{ op: 'remove', id: 'b' }]
    history.push(inverseOps(doc, delB), delB, doc)
    doc = applyCanvasOps(doc, delB)
    history.syncDoc(doc)

    // Agent lands a version prepending X before A and C.
    doc = parseCanvasDoc(
      stringifyCanvasDoc({
        ...doc,
        pages: [page('x', -400, 0), ...doc.pages],
      }),
    )
    history.syncDoc(doc)

    const undoB = history.undo(doc)!
    doc = applyCanvasOps(doc, undoB.undo)
    expect(doc.pages.map((p) => p.id)).toEqual(['x', 'a', 'b', 'c'])

    // 2. Two windows: Window 1 deletes A, Window 2 deletes B, Window 1 undoes A, Window 2 undoes B.
    let shared: CanvasDoc = {
      format: 1,
      canvases: [{ id: 'c1', name: 'Main' }],
      pages: [page('a', 0, 0), page('b', 400, 0), page('c', 800, 0)],
      notes: [],
    }
    const win1 = new CanvasHistory()
    const win2 = new CanvasHistory()
    win1.syncDoc(shared)
    win2.syncDoc(shared)

    const delA: CanvasOp[] = [{ op: 'remove', id: 'a' }]
    win1.push(inverseOps(shared, delA), delA, shared)
    shared = applyCanvasOps(shared, delA)
    win1.syncDoc(shared)
    win2.syncDoc(shared)

    win2.push(inverseOps(shared, delB), delB, shared)
    shared = applyCanvasOps(shared, delB)
    win1.syncDoc(shared)
    win2.syncDoc(shared)

    // Window 1 undoes A first -> [a, c], then Window 2 undoes B -> [a, b, c].
    const w1Undo = win1.undo(shared)!
    shared = applyCanvasOps(shared, w1Undo.undo)
    win1.syncDoc(shared)
    win2.syncDoc(shared)
    expect(shared.pages.map((p) => p.id)).toEqual(['a', 'c'])

    const w2Undo = win2.undo(shared)!
    shared = applyCanvasOps(shared, w2Undo.undo)
    expect(shared.pages.map((p) => p.id)).toEqual(['a', 'b', 'c'])

    // 3. Agent moves D to the front while B is deleted -> B still restores between A and C.
    let reordered: CanvasDoc = {
      format: 1,
      canvases: [{ id: 'c1', name: 'Main' }],
      pages: [page('a', 0, 0), page('b', 400, 0), page('c', 800, 0), page('d', 1200, 0)],
      notes: [],
    }
    const hReorder = new CanvasHistory()
    hReorder.syncDoc(reordered)
    hReorder.push(inverseOps(reordered, delB), delB, reordered)
    reordered = applyCanvasOps(reordered, delB)
    hReorder.syncDoc(reordered)

    reordered = applyCanvasOps(reordered, [{ op: 'order', id: 'd', index: 0 }])
    hReorder.syncDoc(reordered)
    expect(reordered.pages.map((p) => p.id)).toEqual(['d', 'a', 'c'])

    const restoredB = hReorder.undo(reordered)!
    reordered = applyCanvasOps(reordered, restoredB.undo)
    expect(reordered.pages.map((p) => p.id)).toEqual(['d', 'a', 'b', 'c'])
  })

  it('preserves order across multiple canvases, notes, and refused undo rollbacks', () => {
    let doc: CanvasDoc = {
      format: 1,
      canvases: [
        { id: 'c1', name: 'Sheet 1' },
        { id: 'c2', name: 'Sheet 2' },
      ],
      pages: [
        page('x1', 0, 0, 'c2'),
        page('a', 0, 0, 'c1'),
        page('b', 400, 0, 'c1'),
        page('c', 800, 0, 'c1'),
      ],
      notes: [sticky('n1', 0), sticky('n2', 300), sticky('n3', 600)],
    }
    const history = new CanvasHistory()
    history.syncDoc(doc)

    // Delete A then B on c1.
    const stepA = history.push(
      inverseOps(doc, [{ op: 'remove', id: 'a' }]),
      [{ op: 'remove', id: 'a' }],
      doc,
    )
    doc = applyCanvasOps(doc, [{ op: 'remove', id: 'a' }])
    history.syncDoc(doc)

    history.push(inverseOps(doc, [{ op: 'remove', id: 'b' }]), [{ op: 'remove', id: 'b' }], doc)
    doc = applyCanvasOps(doc, [{ op: 'remove', id: 'b' }])
    history.syncDoc(doc)

    // Remote agent deletes x1 on sheet c2, shifting every c1 frame's global index left by 1.
    doc = applyCanvasOps(doc, [{ op: 'remove', id: 'x1' }])
    history.syncDoc(doc)

    // Simulate a refused targeted undo of A followed by a successful retry and undo of B.
    const refused = history.undoStep(stepA.id, doc)!
    history.revertUndoStep(refused)
    expect(history.has(stepA.id)).toBe(true)

    const retried = history.undoStep(stepA.id, doc)!
    doc = applyCanvasOps(doc, retried.step.undo)
    history.syncDoc(doc)
    const undoB = history.undo(doc)!
    doc = applyCanvasOps(doc, undoB.undo)
    expect(doc.pages.map((p) => p.id)).toEqual(['a', 'b', 'c'])

    // Notes also keep their original paint order across out-of-order deletion undos.
    const delN1 = history.push(
      inverseOps(doc, [{ op: 'remove', id: 'n1' }]),
      [{ op: 'remove', id: 'n1' }],
      doc,
    )
    doc = applyCanvasOps(doc, [{ op: 'remove', id: 'n1' }])
    history.syncDoc(doc)
    history.push(inverseOps(doc, [{ op: 'remove', id: 'n2' }]), [{ op: 'remove', id: 'n2' }], doc)
    doc = applyCanvasOps(doc, [{ op: 'remove', id: 'n2' }])
    history.syncDoc(doc)

    const undoN1 = history.undoStep(delN1.id, doc)!
    doc = applyCanvasOps(doc, undoN1.step.undo)
    history.syncDoc(doc)
    const undoN2 = history.undo(doc)!
    doc = applyCanvasOps(doc, undoN2.undo)
    expect(doc.notes.map((n) => n.id)).toEqual(['n1', 'n2', 'n3'])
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
