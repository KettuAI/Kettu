import { describe, expect, it } from 'vitest'
import {
  activeRoutineEditingError,
  beginRoutineFieldSave,
  computeRoutineEditingDraft,
  createRoutineDraftSaver,
  createRoutineEditingState,
  displayedRoutineFields,
  editRoutineField,
  settleRoutineFieldSaveFailure,
  settleRoutineFieldSaveSuccess,
  type RoutineEditingDraft,
  type RoutineSavedFields,
} from './routine-editing-draft'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface UpdateCall {
  changes: Partial<RoutineSavedFields>
  control: Deferred<RoutineSavedFields>
}

function createHarness(
  initial: RoutineSavedFields = { name: 'Daily check', prompt: 'Check status' },
  initialDraft: RoutineEditingDraft | null = null,
) {
  let saved: RoutineSavedFields | null = { ...initial }
  let storedDraft: RoutineEditingDraft | null = initialDraft ? { ...initialDraft } : null
  const activeHistory: boolean[] = []
  const calls: UpdateCall[] = []

  const saver = createRoutineDraftSaver({
    initialSaved: initial,
    initialDraft,
    getSaved: () => saved,
    update: (changes) => {
      const control = deferred<RoutineSavedFields>()
      calls.push({ changes, control })
      return control.promise
    },
    formatError: (err) => (err instanceof Error ? err.message : String(err)),
    onDraftChange: (draft) => {
      storedDraft = draft
    },
    onActiveChange: (active) => {
      activeHistory.push(active)
    },
  })

  const resolveCall = async (index: number, override?: Partial<RoutineSavedFields>) => {
    const call = calls[index]!
    const next: RoutineSavedFields = {
      ...(saved ?? initial),
      ...call.changes,
      ...override,
    }
    saved = next
    call.control.resolve(next)
    await Promise.resolve()
    await Promise.resolve()
  }

  const rejectCall = async (index: number, message: string) => {
    calls[index]!.control.reject(new Error(message))
    await Promise.resolve()
    await Promise.resolve()
  }

  return {
    saver,
    calls,
    activeHistory,
    getSaved: () => saved,
    setSaved: (next: RoutineSavedFields | null) => {
      saved = next
    },
    getStoredDraft: () => storedDraft,
    displayed: () => displayedRoutineFields(saver.getState(), saved ?? initial),
    error: () => activeRoutineEditingError(saver.getState()),
    resolveCall,
    rejectCall,
  }
}

describe('routine editing draft preservation and save-race coordination', () => {
  describe('failed saves preserve unsaved drafts', () => {
    it('retains unsaved name draft and editingDrafts on failed save, survives remount, and retries cleanly', async () => {
      const h = createHarness()
      const unsub = h.saver.subscribe(() => {})

      h.saver.edit('name', '  Weekly audit  ')
      expect(h.displayed().name).toBe('  Weekly audit  ')
      expect(h.getStoredDraft()).toEqual({ name: '  Weekly audit  ' })

      const firstCommit = h.saver.commit('name')
      expect(h.calls).toHaveLength(1)
      expect(h.calls[0]!.changes).toEqual({ name: 'Weekly audit' })

      await h.rejectCall(0, 'Remote host offline')
      expect(await firstCommit).toBe('failed')

      // Unsaved local draft and external editingDrafts entry remain intact after failure.
      expect(h.saver.getState().name.draft).toBe('  Weekly audit  ')
      expect(h.displayed().name).toBe('  Weekly audit  ')
      expect(h.getStoredDraft()).toEqual({ name: '  Weekly audit  ' })
      expect(h.error()).toBe('Remote host offline')

      // Navigating away and returning restores the preserved unsaved draft.
      unsub()
      const remounted = createHarness(h.getSaved()!, h.getStoredDraft())
      expect(remounted.saver.getState().name.draft).toBe('  Weekly audit  ')
      expect(remounted.displayed().name).toBe('  Weekly audit  ')

      // Retrying succeeds and clears both local draft and stored editingDrafts.
      const retry = remounted.saver.commit('name')
      expect(remounted.calls).toHaveLength(1)
      expect(remounted.calls[0]!.changes).toEqual({ name: 'Weekly audit' })
      await remounted.resolveCall(0)
      expect(await retry).toBe('saved')

      expect(remounted.saver.getState().name.draft).toBeNull()
      expect(remounted.displayed().name).toBe('Weekly audit')
      expect(remounted.getStoredDraft()).toBeNull()
      expect(remounted.error()).toBeNull()
    })

    it('retains unsaved prompt draft and editingDrafts on failed save and returns failed so editor stays open', async () => {
      const h = createHarness()
      const unsub = h.saver.subscribe(() => {})

      h.saver.edit('prompt', 'Long carefully written prompt\nwith multiple lines')
      expect(h.getStoredDraft()).toEqual({
        prompt: 'Long carefully written prompt\nwith multiple lines',
      })

      const commit = h.saver.commit('prompt')
      expect(h.calls).toHaveLength(1)
      expect(h.calls[0]!.changes).toEqual({
        prompt: 'Long carefully written prompt\nwith multiple lines',
      })

      await h.rejectCall(0, 'Connection lost')
      expect(await commit).toBe('failed')

      expect(h.saver.getState().prompt.draft).toBe(
        'Long carefully written prompt\nwith multiple lines',
      )
      expect(h.displayed().prompt).toBe('Long carefully written prompt\nwith multiple lines')
      expect(h.getStoredDraft()).toEqual({
        prompt: 'Long carefully written prompt\nwith multiple lines',
      })
      expect(h.error()).toBe('Connection lost')

      // Navigating away and back restores the prompt draft for editing.
      unsub()
      const remounted = createHarness(h.getSaved()!, h.getStoredDraft())
      expect(remounted.saver.getState().prompt.draft).toBe(
        'Long carefully written prompt\nwith multiple lines',
      )

      // Retry succeeds and returns 'saved' so PromptField can exit edit mode.
      const retry = remounted.saver.commit('prompt')
      await remounted.resolveCall(0)
      expect(await retry).toBe('saved')
      expect(remounted.saver.getState().prompt.draft).toBeNull()
      expect(remounted.getStoredDraft()).toBeNull()
      expect(remounted.error()).toBeNull()
    })
  })

  describe('stale save completions do not overwrite newer edits', () => {
    it('keeps newer prompt edit when an earlier in-flight save resolves', async () => {
      const h = createHarness({ name: 'Daily', prompt: 'A' })

      h.saver.edit('prompt', 'B')
      const saveB = h.saver.commit('prompt')
      expect(h.calls).toHaveLength(1)

      // User re-edits while save B is still in flight.
      h.saver.edit('prompt', 'C')
      expect(h.displayed().prompt).toBe('C')

      // Save B resolves late: must NOT overwrite C or close the editor.
      await h.resolveCall(0)
      expect(await saveB).toBe('stale')

      expect(h.getSaved()!.prompt).toBe('B')
      expect(h.saver.getState().prompt.draft).toBe('C')
      expect(h.displayed().prompt).toBe('C')
      expect(h.getStoredDraft()).toEqual({ prompt: 'C' })

      // Committing C persists the newer edit cleanly.
      const saveC = h.saver.commit('prompt')
      expect(h.calls).toHaveLength(2)
      expect(h.calls[1]!.changes).toEqual({ prompt: 'C' })
      await h.resolveCall(1)
      expect(await saveC).toBe('saved')
      expect(h.displayed().prompt).toBe('C')
      expect(h.getStoredDraft()).toBeNull()
    })

    it('keeps newer prompt edit and ignores stale error when an earlier in-flight save rejects', async () => {
      const h = createHarness({ name: 'Daily', prompt: 'A' })

      h.saver.edit('prompt', 'B')
      const saveB = h.saver.commit('prompt')

      h.saver.edit('prompt', 'C')
      await h.rejectCall(0, 'Transient error on B')
      expect(await saveB).toBe('stale')

      expect(h.saver.getState().prompt.draft).toBe('C')
      expect(h.displayed().prompt).toBe('C')
      expect(h.getStoredDraft()).toEqual({ prompt: 'C' })
      expect(h.error()).toBeNull()
    })

    it('keeps newer name edit when an earlier in-flight save resolves or rejects', async () => {
      const h = createHarness({ name: 'Alpha', prompt: 'P' })

      h.saver.edit('name', 'Beta')
      const saveBeta = h.saver.commit('name')

      h.saver.edit('name', 'Gamma')
      await h.resolveCall(0)
      expect(await saveBeta).toBe('stale')

      expect(h.displayed().name).toBe('Gamma')
      expect(h.getStoredDraft()).toEqual({ name: 'Gamma' })

      const saveGamma = h.saver.commit('name')
      h.saver.edit('name', 'Delta')
      await h.rejectCall(1, 'Stale failure on Gamma')
      expect(await saveGamma).toBe('stale')

      expect(h.displayed().name).toBe('Delta')
      expect(h.getStoredDraft()).toEqual({ name: 'Delta' })
      expect(h.error()).toBeNull()
    })

    it('preserves editing back to the original value while a prior save is in flight', async () => {
      const h = createHarness({ name: 'Daily', prompt: 'A' })

      h.saver.edit('prompt', 'B')
      const saveB = h.saver.commit('prompt')

      // User changes prompt back to A while save B is still in flight, then commits.
      h.saver.edit('prompt', 'A')
      expect(h.saver.getState().prompt.draft).toBe('A')
      const saveBackToA = h.saver.commit('prompt')

      // Save B lands on the host, so the queued commit for A must run to restore A.
      await h.resolveCall(0)
      expect(await saveB).toBe('stale')
      expect(h.displayed().prompt).toBe('A')
      expect(h.calls).toHaveLength(2)
      expect(h.calls[1]!.changes).toEqual({ prompt: 'A' })

      await h.resolveCall(1)
      expect(await saveBackToA).toBe('saved')
      expect(h.getSaved()!.prompt).toBe('A')
      expect(h.displayed().prompt).toBe('A')
      expect(h.getStoredDraft()).toBeNull()
    })

    it('skips redundant RPC when editing back to original while the earlier save fails', async () => {
      const h = createHarness({ name: 'Daily', prompt: 'A' })

      h.saver.edit('prompt', 'B')
      const saveB = h.saver.commit('prompt')

      h.saver.edit('prompt', 'A')
      const saveBackToA = h.saver.commit('prompt')

      await h.rejectCall(0, 'Save B failed')
      expect(await saveB).toBe('stale')
      expect(await saveBackToA).toBe('noop')

      expect(h.calls).toHaveLength(1)
      expect(h.saver.getState().prompt.draft).toBeNull()
      expect(h.getStoredDraft()).toBeNull()
      expect(h.error()).toBeNull()
    })
  })

  describe('concurrent and out-of-order save races', () => {
    it('handles arbitrary out-of-order settlement in pure state transitions without data loss', () => {
      const saved: RoutineSavedFields = { name: 'Daily', prompt: 'A' }

      // Case 1: save 2 succeeds before save 1 succeeds -> draft stays cleared, save 1 is stale.
      let s = createRoutineEditingState(saved)
      s = editRoutineField(s, 'prompt', 'B', saved)
      const start1 = beginRoutineFieldSave(s, 'prompt', s.prompt.revision, 'B')
      s = editRoutineField(start1.state, 'prompt', 'C', saved)
      const start2 = beginRoutineFieldSave(s, 'prompt', s.prompt.revision, 'C')

      const settle2 = settleRoutineFieldSaveSuccess(start2.state, start2.ticket)
      expect(settle2.outcome).toBe('applied')
      expect(settle2.state.prompt.draft).toBeNull()

      const settle1After2 = settleRoutineFieldSaveSuccess(settle2.state, start1.ticket)
      expect(settle1After2.outcome).toBe('stale')
      expect(settle1After2.state.prompt.draft).toBeNull()
      expect(settle1After2.state.prompt.inFlight).toBe(0)

      // Case 2: save 2 succeeds, then stale save 1 rejects -> must NOT resurrect draft B or error.
      const settle1RejectAfter2 = settleRoutineFieldSaveFailure(
        settle2.state,
        start1.ticket,
        'Late failure from B',
      )
      expect(settle1RejectAfter2.outcome).toBe('stale')
      expect(settle1RejectAfter2.state.prompt.draft).toBeNull()
      expect(activeRoutineEditingError(settle1RejectAfter2.state)).toBeNull()

      // Case 3: save 2 fails (retaining C + error), then stale save 1 succeeds -> must NOT clear C or error.
      const fail2 = settleRoutineFieldSaveFailure(start2.state, start2.ticket, 'Save C failed')
      expect(fail2.outcome).toBe('failed')
      expect(fail2.state.prompt.draft).toBe('C')
      expect(activeRoutineEditingError(fail2.state)).toBe('Save C failed')

      const staleSuccess1AfterFail2 = settleRoutineFieldSaveSuccess(fail2.state, start1.ticket)
      expect(staleSuccess1AfterFail2.outcome).toBe('stale')
      expect(staleSuccess1AfterFail2.state.prompt.draft).toBe('C')
      expect(activeRoutineEditingError(staleSuccess1AfterFail2.state)).toBe('Save C failed')
      expect(
        computeRoutineEditingDraft(staleSuccess1AfterFail2.state, { name: 'Daily', prompt: 'B' }),
      ).toEqual({ prompt: 'C' })
    })

    it('serializes rapid re-edits, coalesces intermediate commits, and persists only the newest edit', async () => {
      const h = createHarness({ name: 'Daily', prompt: 'A' })

      h.saver.edit('prompt', 'B')
      const saveB = h.saver.commit('prompt')

      // While B is in flight, user commits C then immediately edits to D and commits D.
      h.saver.edit('prompt', 'C')
      const saveC = h.saver.commit('prompt')
      h.saver.edit('prompt', 'D')
      const saveD = h.saver.commit('prompt')

      // C was superseded before leaving the queue.
      expect(await saveC).toBe('stale')
      expect(h.calls).toHaveLength(1)

      // Even if B fails, D runs next and saves cleanly.
      await h.rejectCall(0, 'B failed')
      expect(await saveB).toBe('stale')
      expect(h.calls).toHaveLength(2)
      expect(h.calls[1]!.changes).toEqual({ prompt: 'D' })

      await h.resolveCall(1)
      expect(await saveD).toBe('saved')
      expect(h.getSaved()!.prompt).toBe('D')
      expect(h.displayed().prompt).toBe('D')
      expect(h.getStoredDraft()).toBeNull()
      expect(h.error()).toBeNull()
    })

    it('deduplicates concurrent commits for the same revision (e.g. blur + Done) but allows retry after failure', async () => {
      const h = createHarness({ name: 'Daily', prompt: 'A' })

      h.saver.edit('prompt', 'B')
      const fromBlur = h.saver.commit('prompt')
      const fromDone = h.saver.commit('prompt')

      expect(h.calls).toHaveLength(1)
      await h.rejectCall(0, 'Offline')
      expect(await fromBlur).toBe('failed')
      expect(await fromDone).toBe('failed')
      expect(h.displayed().prompt).toBe('B')

      // Clicking Done again retries the failed save.
      const retry = h.saver.commit('prompt')
      expect(h.calls).toHaveLength(2)
      await h.resolveCall(1)
      expect(await retry).toBe('saved')
      expect(h.getStoredDraft()).toBeNull()
    })
  })

  describe('independent name and prompt edits and live editingDrafts derivation', () => {
    it('does not clear editingDrafts for an unsaved name edit when prompt save finishes (and vice versa)', async () => {
      const h = createHarness({ name: 'NameA', prompt: 'PromptA' })

      // Start saving prompt while name still matches NameA.
      h.saver.edit('prompt', 'PromptB')
      const savePrompt = h.saver.commit('prompt')

      // Edit name while savePrompt is in flight.
      h.saver.edit('name', 'NameB')
      expect(h.getStoredDraft()).toEqual({ name: 'NameB', prompt: 'PromptB' })

      // savePrompt completes: must NOT wipe NameB from editingDrafts!
      await h.resolveCall(0)
      expect(await savePrompt).toBe('saved')
      expect(h.displayed()).toEqual({ name: 'NameB', prompt: 'PromptB' })
      expect(h.getStoredDraft()).toEqual({ name: 'NameB' })

      // Now save name while user starts editing prompt to PromptC.
      const saveName = h.saver.commit('name')
      h.saver.edit('prompt', 'PromptC')

      await h.resolveCall(1)
      expect(await saveName).toBe('saved')
      expect(h.displayed()).toEqual({ name: 'NameB', prompt: 'PromptC' })
      expect(h.getStoredDraft()).toEqual({ prompt: 'PromptC' })
    })

    it('isolates failures between name and prompt saves so one failing does not block or erase the other', async () => {
      const h = createHarness({ name: 'NameA', prompt: 'PromptA' })

      h.saver.edit('name', 'NameB')
      const saveName = h.saver.commit('name')
      h.saver.edit('prompt', 'PromptB')
      const savePrompt = h.saver.commit('prompt')

      // Name save fails; queued prompt save still runs and succeeds.
      await h.rejectCall(0, 'Name rejected')
      expect(await saveName).toBe('failed')
      expect(h.calls).toHaveLength(2)
      expect(h.calls[1]!.changes).toEqual({ prompt: 'PromptB' })

      await h.resolveCall(1)
      expect(await savePrompt).toBe('saved')

      // Prompt is saved cleanly while name keeps its unsaved draft and failure error.
      expect(h.displayed()).toEqual({ name: 'NameB', prompt: 'PromptB' })
      expect(h.getStoredDraft()).toEqual({ name: 'NameB' })
      expect(h.error()).toBe('Name rejected')
    })

    it('follows external saved updates for unedited fields without overwriting unsaved edits', () => {
      const h = createHarness({ name: 'NameA', prompt: 'PromptA' })

      h.saver.edit('name', 'LocalName')
      expect(h.getStoredDraft()).toEqual({ name: 'LocalName' })

      // External update changes prompt while name has a local draft.
      h.setSaved({ name: 'NameA', prompt: 'RemotePrompt' })
      h.saver.syncDraft()

      expect(h.displayed()).toEqual({ name: 'LocalName', prompt: 'RemotePrompt' })
      expect(h.getStoredDraft()).toEqual({ name: 'LocalName' })

      // External update brings saved name in line with LocalName -> stored draft clears.
      h.setSaved({ name: 'LocalName', prompt: 'RemotePrompt' })
      h.saver.syncDraft()
      expect(h.getStoredDraft()).toBeNull()
    })
  })

  describe('explicit Cancel/Escape and revertPrompt ordering', () => {
    it('discards failed or unsaved name edits via cancelName without RPC when idle', async () => {
      const h = createHarness({ name: 'Original', prompt: 'P' })

      h.saver.edit('name', 'FailedName')
      const commit = h.saver.commit('name')
      await h.rejectCall(0, 'Validation error')
      expect(await commit).toBe('failed')
      expect(h.displayed().name).toBe('FailedName')

      expect(await h.saver.cancelName()).toBe('noop')
      expect(h.calls).toHaveLength(1)
      expect(h.displayed().name).toBe('Original')
      expect(h.getStoredDraft()).toBeNull()
      expect(h.error()).toBeNull()
    })

    it('reverts host when cancelName runs while a name save is still in flight and succeeds', async () => {
      const h = createHarness({ name: 'Original', prompt: 'P' })

      h.saver.edit('name', 'Transient')
      const save = h.saver.commit('name')
      const cancel = h.saver.cancelName()

      expect(h.displayed().name).toBe('Original')
      await h.resolveCall(0)
      expect(await save).toBe('stale')

      expect(h.calls).toHaveLength(2)
      expect(h.calls[1]!.changes).toEqual({ name: 'Original' })
      await h.resolveCall(1)
      expect(await cancel).toBe('saved')
      expect(h.getSaved()!.name).toBe('Original')
      expect(h.getStoredDraft()).toBeNull()
    })

    it('reverts host when revertPrompt runs while an earlier blur save is in flight and succeeds', async () => {
      const h = createHarness({ name: 'Daily', prompt: 'Before' })

      h.saver.edit('prompt', 'After')
      const blurSave = h.saver.commit('prompt')

      // User clicks Cancel while blur save is still in flight.
      const revert = h.saver.revertPrompt('Before')
      expect(h.displayed().prompt).toBe('Before')

      await h.resolveCall(0)
      expect(await blurSave).toBe('stale')

      expect(h.calls).toHaveLength(2)
      expect(h.calls[1]!.changes).toEqual({ prompt: 'Before' })
      await h.resolveCall(1)
      expect(await revert).toBe('saved')
      expect(h.getSaved()!.prompt).toBe('Before')
      expect(h.displayed().prompt).toBe('Before')
      expect(h.getStoredDraft()).toBeNull()
    })

    it('skips revertPrompt RPC when an earlier in-flight blur save fails', async () => {
      const h = createHarness({ name: 'Daily', prompt: 'Before' })

      h.saver.edit('prompt', 'After')
      const blurSave = h.saver.commit('prompt')
      const revert = h.saver.revertPrompt('Before')

      await h.rejectCall(0, 'Host offline')
      expect(await blurSave).toBe('stale')
      expect(await revert).toBe('noop')

      expect(h.calls).toHaveLength(1)
      expect(h.displayed().prompt).toBe('Before')
      expect(h.getStoredDraft()).toBeNull()
      expect(h.error()).toBeNull()
    })

    it('does not let a late revertPrompt overwrite a newer re-edit', async () => {
      const h = createHarness({ name: 'Daily', prompt: 'AfterBlur' })

      const revert = h.saver.revertPrompt('Before')
      expect(h.calls).toHaveLength(1)
      expect(h.calls[0]!.changes).toEqual({ prompt: 'Before' })

      // User re-opens editor and types a new prompt while revert is still in flight.
      h.saver.edit('prompt', 'BrandNew')
      await h.resolveCall(0)
      expect(await revert).toBe('stale')

      expect(h.displayed().prompt).toBe('BrandNew')
      expect(h.getStoredDraft()).toEqual({ prompt: 'BrandNew' })
    })
  })

  describe('blank input handling and unmounted in-flight lifecycle', () => {
    it('restores saved value without RPC when committing blank or unchanged text', async () => {
      const h = createHarness({ name: 'Daily', prompt: 'Check status' })

      h.saver.edit('name', '   ')
      expect(await h.saver.commit('name')).toBe('noop')
      expect(h.displayed().name).toBe('Daily')
      expect(h.getStoredDraft()).toBeNull()

      h.saver.edit('name', '  Daily  ')
      expect(await h.saver.commit('name')).toBe('noop')
      expect(h.displayed().name).toBe('Daily')
      expect(h.getStoredDraft()).toBeNull()

      h.saver.edit('prompt', '  \n\t ')
      expect(await h.saver.commit('prompt')).toBe('noop')
      expect(h.displayed().prompt).toBe('Check status')
      expect(h.getStoredDraft()).toBeNull()
      expect(h.calls).toHaveLength(0)
    })

    it('stays active across unmount while a save is in flight and cleans up once settled', async () => {
      const h = createHarness({ name: 'Daily', prompt: 'Old' })
      const unsub = h.saver.subscribe(() => {})
      expect(h.activeHistory).toEqual([true])

      h.saver.edit('prompt', 'New')
      const commit = h.saver.commit('prompt')

      // Unmount while save is still in flight: controller remains active until RPC settles.
      unsub()
      expect(h.saver.listenerCount()).toBe(0)
      expect(h.saver.hasInFlight()).toBe(true)
      expect(h.activeHistory).toEqual([true])

      await h.resolveCall(0)
      expect(await commit).toBe('saved')
      expect(h.saver.hasInFlight()).toBe(false)
      expect(h.getStoredDraft()).toBeNull()
      expect(h.activeHistory).toEqual([true, false])
    })
  })
})
