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

  it('clears previously reported kept span when a subsequent edit grows beyond BOOK_KEPT_CHARS', () => {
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
    expect(keptReports.at(-1)).toBeNull()
    saver.dispose()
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
