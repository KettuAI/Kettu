import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createFrameEdits, createViewerEdits } from './artifact-viewer-edits'
import { createSheetSaveController } from './artifact-sheet-saver'
import { createArtifactTweakCoordinator } from './artifact-tweak-saver'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

function harness() {
  const kept = new Set<string>()
  const told: [string, boolean][] = []
  const edits = createViewerEdits({
    kept: (id) => kept.has(id),
    tell: (id, pending) => told.push([id, pending]),
    waitMs: 4_000,
  })
  return { kept, told, edits }
}

describe("a window's unsaved artifact edits", () => {
  it('are told as they begin and end, and saved when asked', async () => {
    const { told, edits } = harness()
    let dirty = false
    const save = vi.fn(async () => {
      dirty = false
      return true
    })
    edits.register({ artifactId: 'a', pending: () => dirty, save })
    expect(await edits.save('a')).toBeNull()
    expect(save).not.toHaveBeenCalled()

    dirty = true
    edits.changed('a')
    edits.changed('a')
    expect(await edits.save('a')).toBeNull()
    expect(save).toHaveBeenCalledTimes(1)
    expect(told).toEqual([
      ['a', true],
      ['a', false],
    ])
  })

  it('stop a reader when a save fails, is kept from before, or does not settle', async () => {
    const { kept, edits } = harness()
    const off = edits.register({ artifactId: 'a', pending: () => true, save: async () => false })
    expect(await edits.save('a')).toBe('failed')
    off()
    expect(await edits.save('a')).toBeNull()
    kept.add('a')
    expect(await edits.save('a')).toBe('failed')
    kept.clear()

    edits.register({ artifactId: 'a', pending: () => true, save: () => new Promise(() => {}) })
    const stuck = edits.save('a')
    await vi.advanceTimersByTimeAsync(4_000)
    expect(await stuck).toBe('no_answer')
  })

  it('count a save still on its way after its editor closed', async () => {
    const { told, edits } = harness()
    let landed: (saved: boolean) => void = () => {}
    const off = edits.register({ artifactId: 'a', pending: () => true, save: async () => true })
    off()
    edits.track('a', new Promise((resolve) => (landed = resolve)))
    await vi.advanceTimersByTimeAsync(0)
    const asked = edits.save('a')
    landed(true)
    expect(await asked).toBeNull()
    expect(told).toEqual([
      ['a', true],
      ['a', false],
    ])
  })
})

describe("a frame's edits", () => {
  it('are saved with what was typed while an earlier save was on its way', async () => {
    const retry = vi.fn()
    const frame = createFrameEdits(() => null)
    frame.retryWith(retry)
    frame.report('editing')
    frame.report('saving')
    frame.report('editing')
    let saved: boolean | null = null
    void frame.save().then((value) => (saved = value))
    expect(retry).toHaveBeenCalledTimes(1)
    frame.report('saved')
    frame.report('saving')
    await vi.advanceTimersByTimeAsync(500)
    expect(saved).toBeNull()
    frame.report('saved')
    await vi.advanceTimersByTimeAsync(500)
    expect(saved).toBe(true)
    expect(frame.pending()).toBe(false)
  })

  it('are not saved on a conflict, and a change refused outright blocks nothing after', async () => {
    const frame = createFrameEdits(() => null)
    frame.report('editing')
    const saved = frame.save()
    frame.report('conflict')
    expect(await saved).toBe(false)
    expect(frame.pending()).toBe(true)
    frame.report('refused', false)
    expect(frame.pending()).toBe(false)
  })

  it('wait for the frame that takes over what an earlier one left', async () => {
    let left: 'saving' | 'failed' | null = 'saving'
    const retry = vi.fn()
    const frame = createFrameEdits(() => left)
    frame.retryWith(retry)
    expect(frame.pending()).toBe(true)
    const saved = frame.save()
    left = null
    frame.report('saved')
    await vi.advanceTimersByTimeAsync(500)
    expect(await saved).toBe(true)
    expect(retry).not.toHaveBeenCalled()
    left = 'failed'
    expect(await frame.save()).toBe(false)
  })
})

describe('the editors, asked to save inside their own wait', () => {
  it('writes a changed cell at once', async () => {
    const write = vi.fn(async () => ({ ok: true as const, version: 2 }))
    const frame = createFrameEdits(() => null)
    const saver = createSheetSaveController({
      readSnapshot: () => ({ text: 'after', unchanged: false }),
      write,
      onSaveState: (state) => frame.report(state),
    })
    frame.retryWith(() => void saver.retry())
    saver.syncLoaded({ version: 1, text: 'before' })
    saver.markEdited(true)
    expect(frame.pending()).toBe(true)
    const saved = frame.save()
    await vi.advanceTimersByTimeAsync(100)
    expect(await saved).toBe(true)
    expect(write).toHaveBeenCalledExactlyOnceWith(1, 'after')
  })

  it("writes a frame's changed setting at once", async () => {
    const save = vi.fn(async () => ({ version: 2 }))
    const none = () => {}
    const session = createArtifactTweakCoordinator().open({
      artifactId: 'a',
      frameKey: 'params:p1',
      path: 'one.html',
      version: 1,
      save,
      onPending: none,
      onWrote: none,
      onFailed: none,
      onKeepUnsaved: none,
      onDropUnsaved: none,
    })
    expect(session.hasPending()).toBe(false)
    session.change({ size: 7 })
    expect(session.hasPending()).toBe(true)
    expect(await session.retry()).toBe(true)
    expect(session.hasPending()).toBe(false)
    expect(save).toHaveBeenCalledTimes(1)
  })
})
