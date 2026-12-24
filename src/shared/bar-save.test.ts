import { describe, expect, it } from 'vitest'
import { createBarSaveTracker, resolveBarSave, type BarSaveInput } from './bar-save'

function createHarness(initialVersion: number | null) {
  let state = createBarSaveTracker(initialVersion)
  return {
    send(save: BarSaveInput | null, currentVersion: number | null) {
      const res = resolveBarSave(state, save, currentVersion)
      state = res.next
      return res.visible
    },
    get state() {
      return state
    },
  }
}

describe('resolveBarSave', () => {
  it('suppresses "Saved as vN" when a no-op save returns the pre-existing version, then shows a real new version', () => {
    // Artifact opened at v2 (e.g. previously written by an agent).
    const h = createHarness(2)

    // Typing in a cell before committing triggers saving unchanged content -> returns v2.
    expect(h.send({ state: 'pending' }, 2)).toEqual({ state: 'pending' })
    expect(h.send({ state: 'saved', version: 2, edits: 1 }, 2)).toBeNull()

    // A second no-op save while still typing also stays quiet instead of flashing "Saved as v2".
    expect(h.send({ state: 'pending' }, 2)).toEqual({ state: 'pending' })
    expect(h.send({ state: 'saved', version: 2, edits: 1 }, 2)).toBeNull()

    // Committing the edit writes v3; even if host already broadcast currentVersion=3 before the
    // editor reports saved(3), pendingBase=2 ensures "Saved as v3" still shows.
    expect(h.send({ state: 'pending' }, 2)).toEqual({ state: 'pending' })
    expect(h.send({ state: 'saved', version: 3, edits: 1 }, 3)).toEqual({
      state: 'saved',
      version: 3,
      edits: 1,
    })
    expect(h.state.baseVersion).toBe(3)
  })

  it('tracks baseline across idle agent updates and artifact switches', () => {
    const h = createHarness(1)

    // Agent writes v2 while editor is idle.
    expect(h.send(null, 2)).toBeNull()
    expect(h.send({ state: 'pending' }, 2)).toEqual({ state: 'pending' })
    expect(h.send({ state: 'saved', version: 2, edits: 1 }, 2)).toBeNull()

    // Switching to another artifact at v1 resets baseline so saving v2 displays normally.
    expect(h.send(null, 1)).toBeNull()
    expect(h.send({ state: 'pending' }, 1)).toEqual({ state: 'pending' })
    expect(h.send({ state: 'saved', version: 2, edits: 1 }, 2)).toEqual({
      state: 'saved',
      version: 2,
      edits: 1,
    })
  })

  it('keeps failed saves visible and preserves baseline across retries', () => {
    const h = createHarness(2)

    expect(h.send({ state: 'pending' }, 2)).toEqual({ state: 'pending' })
    expect(h.send({ state: 'failed', error: 'offline' }, 2)).toEqual({
      state: 'failed',
      error: 'offline',
    })

    // Retrying succeeds with v3 -> surfaces Saved as v3.
    expect(h.send({ state: 'saved', version: 3, edits: 1 }, 3)).toEqual({
      state: 'saved',
      version: 3,
      edits: 1,
    })
  })
})
