import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applyBookKept,
  bookKeptOf,
  createSheetSaveController,
  hashWorkbookText,
  SHEET_SAVE_AFTER_MS,
  type SheetLoaded,
  type SheetWriteResult,
} from './artifact-sheet-saver'
import {
  BOOK_KEPT_CHARS,
  type BookKept,
  type BookSaveState,
} from './artifact-runtime/workbook-sheet'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function sheetJson(cells: Record<string, string | number>): string {
  return `${JSON.stringify({ sheets: [{ name: 'Sheet1', cells }] }, null, 2)}\n`
}

afterEach(() => {
  vi.useRealTimers()
})

describe('sheet viewer save & unmount flush controller (#6464)', () => {
  it('coalesces rapid cell edits inside the 900ms debounce window into one save', async () => {
    vi.useFakeTimers()
    const baseText = sheetJson({ A1: 1 })
    let gridText = baseText
    const writes: Array<{ base: number; text: string }> = []
    const states: Array<{ state: BookSaveState; version: number | null; undo: boolean }> = []

    const saver = createSheetSaveController({
      readSnapshot: (baseline) => ({ text: gridText, unchanged: gridText === baseline }),
      write: async (base, text) => {
        writes.push({ base, text })
        return { ok: true, version: base + 1 }
      },
      onSaveState: (state, version, undo) => states.push({ state, version, undo }),
    })
    saver.attach()
    expect(saver.syncLoaded({ version: 1, text: baseText })).toBe('load')

    gridText = sheetJson({ A1: 2 })
    saver.markEdited(true)
    await vi.advanceTimersByTimeAsync(500)
    expect(writes).toHaveLength(0)

    gridText = sheetJson({ A1: 2, B1: 3 })
    saver.markEdited(true)
    await vi.advanceTimersByTimeAsync(SHEET_SAVE_AFTER_MS - 1)
    expect(writes).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(1)
    expect(writes).toEqual([{ base: 1, text: sheetJson({ A1: 2, B1: 3 }) }])
    expect(saver.shown()).toEqual({ version: 2, text: sheetJson({ A1: 2, B1: 3 }) })
    expect(states.at(-1)).toEqual({ state: 'saved', version: 2, undo: true })
    saver.dispose()
  })

  it('flushes pending edits immediately on unmount/dispose inside the 900ms window and stays idempotent across pagehide + dispose', async () => {
    vi.useFakeTimers()
    const v1 = sheetJson({ A1: 'before' })
    let gridText: string | null = v1
    const writes: Array<{ base: number; text: string }> = []

    const saver = createSheetSaveController({
      readSnapshot: (baseline) =>
        gridText === null ? null : { text: gridText, unchanged: gridText === baseline },
      write: async (base, text) => {
        writes.push({ base, text })
        return { ok: true, version: base + 1 }
      },
      onSaveState: vi.fn(),
    })
    saver.attach()
    saver.syncLoaded({ version: 1, text: v1 })

    gridText = sheetJson({ A1: 'after' })
    saver.markEdited(true)
    await vi.advanceTimersByTimeAsync(200)
    expect(writes).toHaveLength(0)

    // Pagehide flushes synchronously; a subsequent grid teardown and React dispose must not double-write.
    const flushPromise = saver.flushUrgent()
    gridText = null
    saver.dispose()
    await flushPromise
    await vi.advanceTimersByTimeAsync(SHEET_SAVE_AFTER_MS * 2)

    expect(writes).toEqual([{ base: 1, text: sheetJson({ A1: 'after' }) }])
  })

  it('flushes from cached snapshot on dispose even if grid.snapshot() already returns null', async () => {
    vi.useFakeTimers()
    const v1 = sheetJson({ A1: 10 })
    let gridText: string | null = v1
    const writes: Array<{ base: number; text: string }> = []

    const saver = createSheetSaveController({
      readSnapshot: (baseline) =>
        gridText === null ? null : { text: gridText, unchanged: gridText === baseline },
      write: async (base, text) => {
        writes.push({ base, text })
        return { ok: true, version: 2 }
      },
      onSaveState: vi.fn(),
    })
    saver.attach()
    saver.syncLoaded({ version: 1, text: v1 })

    gridText = sheetJson({ A1: 42 })
    saver.markEdited(true)
    // Simulate grid already disposed before saver cleanup runs.
    gridText = null
    saver.dispose()
    await Promise.resolve()

    expect(writes).toEqual([{ base: 1, text: sheetJson({ A1: 42 }) }])
  })

  it('flushes pending edits when leaving Edit mode and isolates two distinct sheet artifacts without cross-writing', async () => {
    vi.useFakeTimers()
    const writesA: Array<{ base: number; text: string }> = []
    const writesB: Array<{ base: number; text: string }> = []
    const gateA = deferred<SheetWriteResult>()

    const a1 = sheetJson({ A1: 'alpha' })
    const a2 = sheetJson({ A1: 'alpha-edited' })
    let gridA = a1
    const saverA = createSheetSaveController({
      readSnapshot: (baseline) => ({ text: gridA, unchanged: gridA === baseline }),
      write: (base, text) => {
        writesA.push({ base, text })
        return gateA.promise
      },
      onSaveState: vi.fn(),
    })
    saverA.attach()
    saverA.syncLoaded({ version: 1, text: a1 })

    gridA = a2
    saverA.markEdited(true)
    // Switch from Artifact A to Artifact B within 900ms: A disposes and flushes to A's source only.
    saverA.dispose()

    const b1 = sheetJson({ A1: 'beta' })
    let gridB = b1
    const saverB = createSheetSaveController({
      readSnapshot: (baseline) => ({ text: gridB, unchanged: gridB === baseline }),
      write: async (base, text) => {
        writesB.push({ base, text })
        return { ok: true, version: base + 1 }
      },
      onSaveState: vi.fn(),
    })
    saverB.attach()
    saverB.syncLoaded({ version: 5, text: b1 })

    // A's delayed write resolves while B is open; B stays untouched at v5.
    gateA.resolve({ ok: true, version: 2 })
    await Promise.resolve()
    await Promise.resolve()
    expect(writesA).toEqual([{ base: 1, text: a2 }])
    expect(writesB).toHaveLength(0)
    expect(saverB.shown()).toEqual({ version: 5, text: b1 })

    // Editing B and leaving Edit mode flushes B cleanly to B's source on v5.
    gridB = sheetJson({ A1: 'beta-edited' })
    saverB.markEdited(true)
    await saverB.flushIfScheduled()
    expect(writesB).toEqual([{ base: 5, text: sheetJson({ A1: 'beta-edited' }) }])
    saverB.dispose()
  })

  it('flushes pending edits on the old version before loading another version and prevents stale writes from clobbering the new version', async () => {
    vi.useFakeTimers()
    const v1 = sheetJson({ A1: 'v1' })
    const v2 = sheetJson({ A1: 'v2' })
    const v2Edited = sheetJson({ A1: 'v2-edited' })
    let gridText = v2
    const gate = deferred<SheetWriteResult>()
    const writes: Array<{ base: number; text: string }> = []
    const states: BookSaveState[] = []

    const saver = createSheetSaveController({
      readSnapshot: (baseline) => ({ text: gridText, unchanged: gridText === baseline }),
      write: (base, text) => {
        writes.push({ base, text })
        return gate.promise
      },
      onSaveState: (state) => states.push(state),
    })
    saver.attach()
    saver.syncLoaded({ version: 2, text: v2 })

    gridText = v2Edited
    saver.markEdited(true)

    // User clicks v1 in History inside the 900ms window: syncLoaded flushes v2 first, then loads v1.
    expect(saver.syncLoaded({ version: 1, text: v1 })).toBe('load')
    gridText = v1
    expect(writes).toEqual([{ base: 2, text: v2Edited }])
    expect(saver.shown()).toEqual({ version: 1, text: v1 })

    // When the v2 write resolves asynchronously, it must NOT overwrite shown (v1) or report saved on v1.
    const stateCountBefore = states.length
    gate.resolve({ ok: true, version: 3 })
    await Promise.resolve()
    await Promise.resolve()

    expect(saver.shown()).toEqual({ version: 1, text: v1 })
    expect(states).toHaveLength(stateCountBefore)
    saver.dispose()
  })

  it('chains a second edit made during an in-flight save even when unmount/dispose happens before the first save finishes', async () => {
    vi.useFakeTimers()
    const v1 = sheetJson({ A1: '1' })
    const v2 = sheetJson({ A1: '2' })
    const v3 = sheetJson({ A1: '3' })
    let gridText: string | null = v1
    const firstGate = deferred<SheetWriteResult>()
    const writes: Array<{ base: number; text: string }> = []

    const saver = createSheetSaveController({
      readSnapshot: (baseline) =>
        gridText === null ? null : { text: gridText, unchanged: gridText === baseline },
      write: async (base, text) => {
        writes.push({ base, text })
        if (writes.length === 1) return firstGate.promise
        return { ok: true, version: base + 1 }
      },
      onSaveState: vi.fn(),
    })
    saver.attach()
    saver.syncLoaded({ version: 1, text: v1 })

    // First edit starts saving after 900ms.
    gridText = v2
    saver.markEdited(true)
    await vi.advanceTimersByTimeAsync(SHEET_SAVE_AFTER_MS)
    expect(writes).toEqual([{ base: 1, text: v2 }])

    // Second edit arrives while first save is still in-flight, then viewer unmounts immediately.
    gridText = v3
    saver.markEdited(true)
    saver.dispose()
    gridText = null

    firstGate.resolve({ ok: true, version: 2 })
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()

    expect(writes).toEqual([
      { base: 1, text: v2 },
      { base: 2, text: v3 },
    ])
  })

  it('queues a revert back to the original value if edited back while an earlier save is still in-flight', async () => {
    vi.useFakeTimers()
    const v1 = sheetJson({ A1: 'orig' })
    const v2 = sheetJson({ A1: 'temp' })
    let gridText = v1
    const firstGate = deferred<SheetWriteResult>()
    const writes: Array<{ base: number; text: string }> = []

    const saver = createSheetSaveController({
      readSnapshot: (baseline) => ({ text: gridText, unchanged: gridText === baseline }),
      write: async (base, text) => {
        writes.push({ base, text })
        if (writes.length === 1) return firstGate.promise
        return { ok: true, version: base + 1 }
      },
      onSaveState: vi.fn(),
    })
    saver.attach()
    saver.syncLoaded({ version: 1, text: v1 })

    gridText = v2
    saver.markEdited(true)
    await vi.advanceTimersByTimeAsync(SHEET_SAVE_AFTER_MS)
    expect(writes).toEqual([{ base: 1, text: v2 }])

    // Revert back to original v1 while v2 is still in-flight, then dispose.
    gridText = v1
    saver.markEdited(true)
    saver.dispose()

    firstGate.resolve({ ok: true, version: 2 })
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()

    expect(writes).toEqual([
      { base: 1, text: v2 },
      { base: 2, text: v1 },
    ])
  })

  it('cancels pending debounced edits on Undo so a subsequent unmount does not overwrite the undo', async () => {
    vi.useFakeTimers()
    const v1 = sheetJson({ A1: 'initial' })
    const v2 = sheetJson({ A1: 'first' })
    const v3Draft = sheetJson({ A1: 'second-unsaved' })
    let gridText = v1
    const writes: Array<{ base: number; text: string }> = []
    const restored: SheetLoaded[] = []

    const saver = createSheetSaveController({
      readSnapshot: (baseline) => ({ text: gridText, unchanged: gridText === baseline }),
      write: async (base, text) => {
        writes.push({ base, text })
        return { ok: true, version: base + 1 }
      },
      onSaveState: vi.fn(),
      onRestored: (loaded) => {
        restored.push(loaded)
        gridText = loaded.text
      },
    })
    saver.attach()
    saver.syncLoaded({ version: 1, text: v1 })

    gridText = v2
    saver.markEdited(true)
    await vi.advanceTimersByTimeAsync(SHEET_SAVE_AFTER_MS)
    expect(writes).toEqual([{ base: 1, text: v2 }])

    // Make another edit inside 900ms, then click Undo before it saves.
    gridText = v3Draft
    saver.markEdited(true)
    await saver.undo()
    saver.dispose()
    await vi.advanceTimersByTimeAsync(SHEET_SAVE_AFTER_MS * 2)

    expect(writes).toEqual([
      { base: 1, text: v2 },
      { base: 2, text: v1 },
    ])
    expect(restored).toEqual([{ version: 3, text: v1 }])
  })

  it('does not auto-retry a resting failed save on unmount, but retries on explicit retry()', async () => {
    vi.useFakeTimers()
    const v1 = sheetJson({ A1: '1' })
    const v2 = sheetJson({ A1: '2' })
    let gridText = v1
    let shouldFail = true
    const writes: Array<{ base: number; text: string }> = []
    const states: Array<{ state: BookSaveState; kept?: BookKept | null }> = []

    const saver = createSheetSaveController({
      readSnapshot: (baseline) => ({ text: gridText, unchanged: gridText === baseline }),
      write: async (base, text) => {
        writes.push({ base, text })
        return shouldFail ? { ok: false, code: 'failed' } : { ok: true, version: base + 1 }
      },
      onSaveState: (state, _version, _undo, kept) => states.push({ state, kept }),
    })
    saver.attach()
    saver.syncLoaded({ version: 1, text: v1 })

    gridText = v2
    saver.markEdited(true)
    await vi.advanceTimersByTimeAsync(SHEET_SAVE_AFTER_MS)
    expect(writes).toHaveLength(1)
    expect(states.at(-1)?.state).toBe('failed')
    expect(states.at(-1)?.kept?.autoSave).toBe(false)

    // Unmounting an untouched failed draft must not fire another write.
    saver.dispose()
    await vi.advanceTimersByTimeAsync(SHEET_SAVE_AFTER_MS * 2)
    expect(writes).toHaveLength(1)

    // Re-attaching (or explicit retry while mounted) retries cleanly.
    saver.attach()
    shouldFail = false
    await saver.retry()
    expect(writes).toHaveLength(2)
    expect(states.at(-1)).toEqual({ state: 'saved', kept: null })
    saver.dispose()
  })

  it('converges to saved when a reopen auto-save races with an unmount flush that already landed on the host', async () => {
    const v1 = sheetJson({ A1: 'old' })
    const v2 = sheetJson({ A1: 'new' })
    const kept = bookKeptOf(v1, v2, 1, true)!
    expect(kept).not.toBeNull()

    let gridText = v1
    const states: Array<{ state: BookSaveState; version: number | null; kept?: BookKept | null }> =
      []
    const saver = createSheetSaveController({
      readSnapshot: (baseline) => ({ text: gridText, unchanged: gridText === baseline }),
      write: async () => ({ ok: false, code: 'conflict' }),
      readLatest: async () => ({ version: 2, text: v2 }),
      onSaveState: (state, version, _undo, nextKept) =>
        states.push({ state, version, kept: nextKept }),
    })
    saver.attach()
    saver.syncLoaded({ version: 1, text: v1 })

    const outcome = saver.restoreKept(kept, {
      canEdit: true,
      isHead: true,
      applyWorkbook: (text) => {
        gridText = text
        return true
      },
    })
    expect(outcome).toBe('applied')
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()

    expect(saver.shown()).toEqual({ version: 2, text: v2 })
    expect(states.at(-1)).toEqual({ state: 'saved', version: 2, kept: null })
    saver.dispose()
  })

  it('survives React StrictMode attach -> dispose -> attach lifecycle cleanly', async () => {
    vi.useFakeTimers()
    const v1 = sheetJson({ A1: 'start' })
    let gridText = v1
    const writes: Array<{ base: number; text: string }> = []

    const saver = createSheetSaveController({
      readSnapshot: (baseline) => ({ text: gridText, unchanged: gridText === baseline }),
      write: async (base, text) => {
        writes.push({ base, text })
        return { ok: true, version: base + 1 }
      },
      onSaveState: vi.fn(),
    })

    // Simulated React StrictMode mount -> cleanup -> remount before any edit.
    saver.attach()
    saver.dispose()
    saver.attach()

    saver.syncLoaded({ version: 1, text: v1 })
    gridText = sheetJson({ A1: 'edited-after-strictmode' })
    saver.markEdited(true)
    await vi.advanceTimersByTimeAsync(SHEET_SAVE_AFTER_MS)

    expect(writes).toEqual([{ base: 1, text: sheetJson({ A1: 'edited-after-strictmode' }) }])
    saver.dispose()
  })

  it('keeps the newest text when an edit grows beyond BOOK_KEPT_CHARS (#10516)', () => {
    const v1 = sheetJson({ A1: 'a' })
    let gridText = v1
    const keptReports: Array<BookKept | null | undefined> = []

    const saver = createSheetSaveController({
      readSnapshot: (baseline) => ({ text: gridText, unchanged: gridText === baseline }),
      write: async (base) => ({ ok: true, version: base + 1 }),
      onSaveState: (_state, _version, _undo, kept) => keptReports.push(kept),
    })
    saver.attach()
    saver.syncLoaded({ version: 1, text: v1 })

    gridText = sheetJson({ A1: 'small' })
    saver.markEdited(true)
    expect(keptReports.at(-1)).not.toBeNull()
    expect(keptReports.at(-1)).toBeDefined()

    gridText = sheetJson({ A1: 'x'.repeat(BOOK_KEPT_CHARS + 100) })
    saver.markEdited(true)
    expect(applyBookKept({ version: 1, text: v1 }, keptReports.at(-1)!)).toEqual({
      kind: 'patched',
      text: gridText,
    })
    saver.dispose()
  })
})

describe('sheet save queue across versions, failures and reverts', () => {
  const A = sheetJson({ A1: 'A' })
  const B = sheetJson({ A1: 'B' })
  const C = sheetJson({ A1: 'C' })
  const D = sheetJson({ A1: 'D' })
  const X = sheetJson({ A1: 'X' })
  const Y = sheetJson({ A1: 'Y' })

  /** A saver on a grid the test types into, whose writes wait until the test answers them. */
  function harness() {
    vi.useFakeTimers()
    let gridText = A
    const writes: Array<{ base: number; text: string }> = []
    const answers: Array<(result: SheetWriteResult) => void> = []
    const states: Array<{ state: BookSaveState; undo: boolean; kept?: BookKept | null }> = []
    const saver = createSheetSaveController({
      readSnapshot: (baseline) => ({ text: gridText, unchanged: gridText === baseline }),
      write: (base, text) => {
        writes.push({ base, text })
        const gate = deferred<SheetWriteResult>()
        answers.push(gate.resolve)
        return gate.promise
      },
      onSaveState: (state, _version, undo, kept) => states.push({ state, undo, kept }),
      onRestored: (loaded) => {
        gridText = loaded.text
      },
    })
    saver.attach()
    const load = (version: number, text: string) => {
      expect(saver.syncLoaded({ version, text })).toBe('load')
      gridText = text
    }
    load(1, A)
    return {
      saver,
      writes,
      states,
      load,
      edit: (text: string) => {
        gridText = text
        saver.markEdited(true)
      },
      /** Answers the nth write, from 0, and lets what follows it run. */
      answer: async (index: number, result: SheetWriteResult) => {
        answers[index]!(result)
        await vi.advanceTimersByTimeAsync(0)
      },
    }
  }

  it('undoes only to the version loaded last, never across a version switch (#8712)', async () => {
    const { saver, writes, states, load, edit, answer } = harness()
    edit(B)
    void saver.flushIfScheduled()
    await answer(0, { ok: true, version: 2 })

    load(5, X)
    edit(Y)
    // Nothing of this version is saved yet, so an undo has nothing to do and keeps the edit.
    await saver.undo()
    void saver.flushIfScheduled()
    await answer(1, { ok: true, version: 6 })
    expect(states.at(-1)).toMatchObject({ state: 'saved', undo: true })

    void saver.undo()
    await answer(2, { ok: true, version: 7 })
    expect(writes).toEqual([
      { base: 1, text: B },
      { base: 5, text: Y },
      { base: 6, text: X },
    ])
    expect(saver.shown()).toEqual({ version: 7, text: X })
    saver.dispose()
  })

  it.each([
    ['a plain flush', false, { ok: true, version: 2 }],
    ['an urgent flush', true, { ok: true, version: 2 }],
    ['a plain flush after the old save fails', false, { ok: false, code: 'conflict' }],
    ['an urgent flush after the old save fails', true, { ok: false, code: 'conflict' }],
  ] as const)(
    'saves edits made after a version switch on the new version with %s (#8713)',
    async (_name, urgent, first) => {
      const { saver, writes, states, load, edit, answer } = harness()
      edit(B)
      void saver.flushIfScheduled()

      load(5, X)
      edit(Y)
      void (urgent ? saver.flushUrgent() : saver.flushIfScheduled())
      await answer(0, first)
      expect(writes).toEqual([
        { base: 1, text: B },
        { base: 5, text: Y },
      ])

      await answer(1, { ok: true, version: 6 })
      expect(saver.shown()).toEqual({ version: 6, text: Y })
      expect(states.at(-1)).toEqual({ state: 'saved', undo: true, kept: null })

      // Autosave goes on for the edits that follow.
      edit(D)
      await vi.advanceTimersByTimeAsync(SHEET_SAVE_AFTER_MS)
      expect(writes.at(-1)).toEqual({ base: 6, text: D })
      expect(writes).toHaveLength(3)
      saver.dispose()
    },
  )

  it('keeps the drafts of both versions when each waits for the same save (#8713)', async () => {
    const { saver, writes, load, edit, answer } = harness()
    edit(B)
    void saver.flushIfScheduled()
    edit(C)
    load(5, X)
    edit(Y)
    saver.dispose()

    await answer(0, { ok: true, version: 2 })
    await answer(1, { ok: true, version: 3 })
    expect(writes).toEqual([
      { base: 1, text: B },
      { base: 2, text: C },
      { base: 5, text: Y },
    ])
  })

  it('saves an edit of the new version made while an undo was still being written (#8713)', async () => {
    const { saver, writes, load, edit, answer } = harness()
    edit(B)
    void saver.flushIfScheduled()
    await answer(0, { ok: true, version: 2 })
    void saver.undo()

    load(5, X)
    edit(Y)
    await vi.advanceTimersByTimeAsync(SHEET_SAVE_AFTER_MS)
    await answer(1, { ok: true, version: 3 })
    expect(writes).toEqual([
      { base: 1, text: B },
      { base: 2, text: A },
      { base: 5, text: Y },
    ])
    expect(saver.shown()).toEqual({ version: 5, text: X })
    saver.dispose()
  })

  it.each([
    ['queued', true],
    ['still resting', false],
  ])('keeps the newest draft, %s, when a save fails (#8714)', async (_name, urgent) => {
    const { saver, writes, states, edit, answer } = harness()
    edit(B)
    void saver.flushIfScheduled()
    edit(C)
    if (urgent) void saver.flushUrgent()
    await answer(0, { ok: false, code: 'failed' })

    expect(writes).toEqual([{ base: 1, text: B }])
    expect(states.at(-1)).toEqual({
      state: 'failed',
      undo: false,
      kept: bookKeptOf(A, C, 1, false),
    })

    void saver.retry()
    expect(writes.at(-1)).toEqual({ base: 1, text: C })
    expect(writes).toHaveLength(2)
    saver.dispose()
  })

  it('drops a queued draft once the edit is back to what is being saved (#8715)', async () => {
    const { saver, writes, states, edit, answer } = harness()
    edit(B)
    void saver.flushIfScheduled()
    edit(C)
    void saver.flushUrgent()
    edit(B)
    void saver.flushUrgent()
    await answer(0, { ok: true, version: 2 })

    expect(writes).toEqual([{ base: 1, text: B }])
    expect(saver.shown()).toEqual({ version: 2, text: B })
    expect(states.at(-1)).toEqual({ state: 'saved', undo: true, kept: null })
    saver.dispose()
  })

  it('saves an edit made after a draft was queued as the last version (#8715)', async () => {
    const { saver, writes, edit, answer } = harness()
    edit(B)
    void saver.flushIfScheduled()
    edit(C)
    void saver.flushUrgent()
    edit(D)
    void saver.flushIfScheduled()
    await answer(0, { ok: true, version: 2 })
    await answer(1, { ok: true, version: 3 })
    await answer(writes.length - 1, { ok: true, version: 4 })

    expect(writes.at(-1)?.text).toBe(D)
    expect(saver.shown()?.text).toBe(D)
    saver.dispose()
  })
})

describe('what a sheet says it has not saved (#10237)', () => {
  function sheet() {
    let text = 'before'
    let version = 1
    const states: [string, number | null][] = []
    const saver = createSheetSaveController({
      readSnapshot: (baseline) => ({ text, unchanged: text === baseline }),
      write: async () => ({ ok: true, version: ++version }),
      onSaveState: (state, saved) => states.push([state, saved]),
    })
    saver.syncLoaded({ version: 1, text })
    return { saver, states, type: (next: string) => (text = next) }
  }

  it('counts a cell still being typed in, past the save of an earlier one', async () => {
    vi.useFakeTimers()
    const { saver, states, type } = sheet()
    type('one')
    saver.markEdited(true)
    saver.markTyping(true)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(states).toEqual([
      ['editing', null],
      ['saving', null],
      ['saved', 2],
      ['editing', null],
    ])
    // Entered as the viewer is asked to save.
    type('two')
    saver.markEdited(true)
    saver.markTyping(false)
    await saver.retry()
    expect(states.at(-1)).toEqual(['saved', 3])
  })

  it('holds nothing once a cell is left as it was, or an edit is taken back', () => {
    const { saver, states } = sheet()
    saver.markTyping(true)
    saver.markTyping(false)
    expect(states).toEqual([
      ['editing', null],
      ['saved', 1],
    ])
    const again = sheet()
    again.type('one')
    again.saver.markEdited(true)
    again.type('before')
    again.saver.markEdited(true)
    expect(again.states.at(-1)).toEqual(['saved', 1])
  })
})

describe('an edit that did not save (#10516)', () => {
  const large = (value: string) => sheetJson({ A1: value, B1: 'x'.repeat(BOOK_KEPT_CHARS * 2) })

  /** An artifact's versions, and frames that show it one after another. */
  function host() {
    vi.useFakeTimers()
    const versions = [sheetJson({ A1: 'first' })]
    const link = { down: false }
    const kept = { now: null as BookKept | null }
    const frame = () => {
      let grid = versions.at(-1)!
      const states: BookSaveState[] = []
      const saver = createSheetSaveController({
        readSnapshot: (baseline) => ({ text: grid, unchanged: grid === baseline }),
        write: async (base, text) => {
          if (link.down) return { ok: false, code: 'failed' }
          if (base !== versions.length) return { ok: false, code: 'conflict' }
          return { ok: true, version: versions.push(text) }
        },
        readVersion: async (version) => versions[version - 1] ?? null,
        onSaveState: (state, _version, _undo, now) => {
          states.push(state)
          if (state === 'saved') kept.now = null
          else if (now) kept.now = now
        },
        onRestored: (loaded) => (grid = loaded.text),
      })
      saver.attach()
      const load = () => {
        const loaded = { version: versions.length, text: versions.at(-1)! }
        if (saver.syncLoaded(loaded) === 'load') grid = loaded.text
      }
      load()
      return {
        saver,
        states,
        load,
        grid: () => grid,
        edit: async (text: string) => {
          grid = text
          saver.markEdited(true)
          await vi.advanceTimersByTimeAsync(SHEET_SAVE_AFTER_MS)
        },
        restore: async () => {
          const outcome = saver.restoreKept(kept.now!, {
            canEdit: true,
            isHead: true,
            applyWorkbook: (text) => {
              grid = text
              return true
            },
          })
          await vi.advanceTimersByTimeAsync(0)
          return outcome
        },
      }
    }
    return { versions, link, kept, frame }
  }

  it('is there whole in the next frame after a small and then a large one, and goes once saved', async () => {
    const { versions, link, kept, frame } = host()
    link.down = true
    const first = frame()
    await first.edit(sheetJson({ A1: 'small' }))
    await first.edit(large('newest'))
    expect(first.states.at(-1)).toBe('failed')
    first.saver.dispose()

    const second = frame()
    expect(await second.restore()).toBe('applied')
    expect(second.grid()).toBe(large('newest'))
    expect(second.states.at(-1)).toBe('failed')
    link.down = false
    await second.saver.retry()
    expect(versions.at(-1)).toBe(large('newest'))
    expect(kept.now).toBeNull()
  })

  it('outlives a newer version, in the frame and in the next one, until Retry writes it', async () => {
    const { versions, link, kept, frame } = host()
    link.down = true
    const first = frame()
    await first.edit(large('mine'))
    link.down = false
    versions.push(sheetJson({ A1: 'theirs' }))
    first.load()
    expect(first.grid()).toBe(versions[1])
    // A later edit saves, which says nothing of the one that waits.
    await first.edit(sheetJson({ A1: 'theirs', C1: 1 }))
    expect(versions).toHaveLength(3)
    expect(first.states.at(-1)).toBe('conflict')
    expect(kept.now).not.toBeNull()
    first.saver.dispose()

    const second = frame()
    expect(await second.restore()).toBe('conflict')
    expect(kept.now).not.toBeNull()
    await second.saver.retry()
    expect(second.grid()).toBe(large('mine'))
    expect(versions.at(-1)).toBe(large('mine'))
    expect(second.states.at(-1)).toBe('saved')
    expect(kept.now).toBeNull()
  })

  it('stays when Retry cannot read the version it was made on', async () => {
    const { versions, link, kept, frame } = host()
    link.down = true
    const first = frame()
    await first.edit(large('mine'))
    first.saver.dispose()
    link.down = false
    versions.push(sheetJson({ A1: 'theirs' }))
    versions[0] = 'gone'
    const second = frame()
    await second.restore()
    await second.saver.retry()
    expect(second.states.at(-1)).toBe('conflict')
    expect(kept.now).not.toBeNull()
    expect(versions).toHaveLength(2)
  })

  it('is found in a version its window did not see land, with others after it', async () => {
    const { versions, link, kept, frame } = host()
    link.down = true
    const first = frame()
    await first.edit(large('mine'))
    first.saver.dispose()
    versions.push(large('mine'), sheetJson({ A1: 'later' }))
    const second = frame()
    await second.restore()
    expect(second.states).toEqual(['conflict', 'saved'])
    expect(kept.now).toBeNull()
  })

  it('is told anew when it was typed while an earlier one saved', async () => {
    const { link, kept, frame } = host()
    const { saver, states, edit } = frame()
    void edit(sheetJson({ A1: 'one' }))
    await vi.advanceTimersByTimeAsync(SHEET_SAVE_AFTER_MS)
    link.down = true
    await edit(large('two'))
    expect(states.at(-1)).toBe('failed')
    expect(applyBookKept(saver.shown()!, kept.now!)).toEqual({
      kind: 'patched',
      text: large('two'),
    })
  })
})

describe('workbook kept diff helpers', () => {
  it('detects landed edits, applies matching spans, and detects conflicts for insertions, deletions, and CJK text', () => {
    const base = sheetJson({ A1: '销售额', B1: 100 })
    const edited = sheetJson({ A1: '总销售额', B1: 250 })
    const deleted = sheetJson({ A1: '销售额' })

    const editKept = bookKeptOf(base, edited, 1, true)!
    expect(editKept.hash).toBe(hashWorkbookText(edited))
    expect(applyBookKept({ version: 1, text: base }, editKept)).toEqual({
      kind: 'patched',
      text: edited,
    })
    expect(applyBookKept({ version: 2, text: edited }, editKept)).toEqual({
      kind: 'already-saved',
    })
    expect(
      applyBookKept({ version: 2, text: sheetJson({ A1: 'other', B1: 999 }) }, editKept),
    ).toEqual({ kind: 'conflict' })

    // Deletion produces an empty `now` span and must still distinguish v1 vs landed v2 accurately.
    const deleteKept = bookKeptOf(base, deleted, 1, true)!
    expect(deleteKept.now).toBe('')
    expect(applyBookKept({ version: 1, text: base }, deleteKept)).toEqual({
      kind: 'patched',
      text: deleted,
    })
    expect(applyBookKept({ version: 2, text: deleted }, deleteKept)).toEqual({
      kind: 'already-saved',
    })
  })

  it('returns null when unchanged or larger than BOOK_KEPT_CHARS', () => {
    const base = sheetJson({ A1: 'same' })
    expect(bookKeptOf(base, base, 1)).toBeNull()
    expect(bookKeptOf(base, sheetJson({ A1: 'y'.repeat(BOOK_KEPT_CHARS + 1) }), 1)).toBeNull()
  })
})
