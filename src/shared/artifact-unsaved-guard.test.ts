import { describe, expect, it, vi } from 'vitest'
import enArtifacts from './locales/en/artifacts.json'
import enCommon from './locales/en/common.json'
import zhArtifacts from './locales/zh-CN/artifacts.json'
import zhCommon from './locales/zh-CN/common.json'
import { createArtifactUnsavedCoordinator } from './artifact-unsaved-guard'
import { createUnsavedGuardController } from './unsaved-guard'

function createHarness() {
  const guard = createUnsavedGuardController()
  const stored = new Map<string, Set<string>>()
  const fallbackTitles = new Map<string, string>()

  const coordinator = createArtifactUnsavedCoordinator({
    guard,
    getStoredSlots: (id) => [...(stored.get(id) ?? [])],
    dropStored: (id) => {
      stored.delete(id)
    },
    resolveTitle: (id) => fallbackTitles.get(id) ?? 'Artifact',
  })

  const keepSlot = (id: string, slot: string) => {
    let set = stored.get(id)
    if (!set) {
      set = new Set()
      stored.set(id, set)
    }
    set.add(slot)
    coordinator.notifyDirtyChange()
  }

  return { guard, stored, fallbackTitles, coordinator, keepSlot }
}

describe('createArtifactUnsavedCoordinator (#8026)', () => {
  it('leaves clean artifacts synchronously without prompting', () => {
    const { guard, coordinator } = createHarness()
    const proceed = vi.fn()

    expect(coordinator.guardLeave('art-clean', proceed)).toBe(true)
    expect(proceed).toHaveBeenCalledTimes(1)
    expect(guard.getSnapshot().pending).toBeNull()
  })

  it('saves then leaves when Save succeeds, and blocks leave when Save fails or stays dirty', async () => {
    const { guard, stored, coordinator, keepSlot } = createHarness()
    coordinator.registerTitle('art-doc', 'Architecture Spec')

    let dirty = true
    let shouldSucceed = false
    const save = vi.fn(async () => {
      if (!shouldSucceed) return false
      dirty = false
      stored.delete('art-doc')
      return true
    })
    coordinator.registerSource({
      artifactId: 'art-doc',
      slot: 'document',
      isDirty: () => dirty,
      save,
    })
    keepSlot('art-doc', 'document')

    // 1. Save fails -> blocks leave and preserves unsaved state.
    const leaveFailed = vi.fn()
    expect(coordinator.guardLeave('art-doc', leaveFailed)).toBe(false)
    expect(guard.getSnapshot().pending).toMatchObject({
      name: 'Architecture Spec',
      saveDisabled: false,
      saving: false,
    })

    await guard.answer('save')
    expect(save).toHaveBeenCalledTimes(1)
    expect(leaveFailed).not.toHaveBeenCalled()
    expect(guard.getSnapshot().pending).toBeNull()
    expect(coordinator.isDirty('art-doc')).toBe(true)

    // 2. Save succeeds -> leaves cleanly and clears stored unsaved state.
    shouldSucceed = true
    const leaveSucceeded = vi.fn()
    expect(coordinator.guardLeave('art-doc', leaveSucceeded)).toBe(false)
    await guard.answer('save')
    expect(save).toHaveBeenCalledTimes(2)
    expect(leaveSucceeded).toHaveBeenCalledTimes(1)
    expect(guard.getSnapshot().pending).toBeNull()
    expect(coordinator.isDirty('art-doc')).toBe(false)
  })

  it('blocks leave when Save throws or editor remains dirty after Save resolves true', async () => {
    const { guard, coordinator } = createHarness()
    coordinator.registerSource({
      artifactId: 'art-throw',
      slot: 'slides',
      isDirty: () => true,
      save: async () => {
        throw new Error('offline')
      },
    })

    const leaveAfterThrow = vi.fn()
    expect(coordinator.guardLeave('art-throw', leaveAfterThrow)).toBe(false)
    await guard.answer('save')
    expect(leaveAfterThrow).not.toHaveBeenCalled()
    expect(guard.getSnapshot().pending).toBeNull()

    coordinator.registerSource({
      artifactId: 'art-still-dirty',
      slot: 'sheet',
      isDirty: () => true,
      save: async () => true,
    })

    const leaveWhileDirty = vi.fn()
    expect(coordinator.guardLeave('art-still-dirty', leaveWhileDirty)).toBe(false)
    await guard.answer('save')
    expect(leaveWhileDirty).not.toHaveBeenCalled()
    expect(guard.getSnapshot().pending).toBeNull()
  })

  it("discards unsaved changes and leaves on Don't save, and stays with changes intact on Cancel", async () => {
    const { guard, stored, coordinator, keepSlot } = createHarness()
    coordinator.registerTitle('art-canvas', 'Landing Page')

    let dirty = true
    const save = vi.fn(async () => true)
    const discard = vi.fn(() => {
      dirty = false
    })
    coordinator.registerSource({
      artifactId: 'art-canvas',
      slot: 'params:hero',
      isDirty: () => dirty,
      save,
      discard,
    })
    keepSlot('art-canvas', 'params:hero')

    // 1. Cancel stays without calling save or discard.
    const cancelLeave = coordinator.confirmLeave('art-canvas')
    expect(guard.getSnapshot().pending?.name).toBe('Landing Page')
    await guard.answer('cancel')
    expect(await cancelLeave).toBe(false)
    expect(save).not.toHaveBeenCalled()
    expect(discard).not.toHaveBeenCalled()
    expect(stored.has('art-canvas')).toBe(true)
    expect(coordinator.isDirty('art-canvas')).toBe(true)

    // 2. Don't save invokes discard, drops stored entries, and leaves.
    const discardLeave = coordinator.confirmLeave('art-canvas')
    await guard.answer('discard')
    expect(await discardLeave).toBe(true)
    expect(save).not.toHaveBeenCalled()
    expect(discard).toHaveBeenCalledTimes(1)
    expect(stored.has('art-canvas')).toBe(false)
    expect(coordinator.isDirty('art-canvas')).toBe(false)
  })

  it('prevents duplicate prompts on concurrent triggers while prompting or saving', async () => {
    const { guard, coordinator } = createHarness()
    coordinator.registerTitle('art-race', 'Race Doc')

    let dirty = true
    let resolveSave!: (ok: boolean) => void
    const save = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSave = resolve
        }),
    )
    coordinator.registerSource({
      artifactId: 'art-race',
      slot: 'document',
      isDirty: () => dirty,
      save,
    })

    const firstProceed = vi.fn()
    const firstAbort = vi.fn()
    const duplicateProceed = vi.fn()
    const duplicateAbort = vi.fn()

    expect(coordinator.guardLeave('art-race', firstProceed, { onAbort: firstAbort })).toBe(false)
    const initialPending = guard.getSnapshot().pending
    expect(initialPending?.name).toBe('Race Doc')

    // Concurrent trigger while prompt is open is ignored without replacing the active prompt.
    expect(coordinator.guardLeave('art-race', duplicateProceed, { onAbort: duplicateAbort })).toBe(
      false,
    )
    expect(duplicateProceed).not.toHaveBeenCalled()
    expect(duplicateAbort).toHaveBeenCalledTimes(1)
    expect(firstAbort).not.toHaveBeenCalled()
    expect(guard.getSnapshot().pending).toBe(initialPending)

    // Start saving and trigger again while save is in flight.
    const savingPromise = guard.answer('save')
    expect(guard.getSnapshot().pending?.saving).toBe(true)
    const thirdLeave = coordinator.confirmLeave('art-race')
    expect(await thirdLeave).toBe(false)

    dirty = false
    resolveSave(true)
    await savingPromise
    expect(firstProceed).toHaveBeenCalledTimes(1)
    expect(firstAbort).not.toHaveBeenCalled()
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('handles multi-artifact batch leave cleanly without losing edits when a later prompt is cancelled', async () => {
    const { guard, stored, coordinator, keepSlot } = createHarness()
    coordinator.registerTitle('art-1', 'Doc One')
    coordinator.registerTitle('art-2', 'Doc Two')

    let dirty1 = true
    let dirty2 = true
    const discard1 = vi.fn(() => {
      dirty1 = false
    })
    const discard2 = vi.fn(() => {
      dirty2 = false
    })
    coordinator.registerSource({
      artifactId: 'art-1',
      slot: 'document',
      isDirty: () => dirty1,
      save: async () => {
        dirty1 = false
        stored.delete('art-1')
        return true
      },
      discard: discard1,
    })
    coordinator.registerSource({
      artifactId: 'art-2',
      slot: 'document',
      isDirty: () => dirty2,
      save: async () => {
        dirty2 = false
        stored.delete('art-2')
        return true
      },
      discard: discard2,
    })
    keepSlot('art-1', 'document')
    keepSlot('art-2', 'document')

    // Batch with clean + duplicate + dirty ids prompts only each unique dirty artifact.
    const batchCancelled = vi.fn()
    expect(coordinator.guardLeave(['art-clean', 'art-1', 'art-1', 'art-2'], batchCancelled)).toBe(
      false,
    )
    expect(guard.getSnapshot().pending?.name).toBe('Doc One')

    await guard.answer('discard')
    expect(guard.getSnapshot().pending?.name).toBe('Doc Two')
    await guard.answer('cancel')
    expect(batchCancelled).not.toHaveBeenCalled()
    expect(discard1).not.toHaveBeenCalled()
    expect(stored.has('art-1')).toBe(true)
    expect(stored.has('art-2')).toBe(true)

    // Saving first and discarding second proceeds once both settle.
    const batchProceed = vi.fn()
    expect(coordinator.guardLeave(['art-1', 'art-2'], batchProceed)).toBe(false)
    await guard.answer('save')
    expect(guard.getSnapshot().pending?.name).toBe('Doc Two')
    await guard.answer('discard')
    expect(batchProceed).toHaveBeenCalledTimes(1)
    expect(discard2).toHaveBeenCalledTimes(1)
    expect(stored.size).toBe(0)
  })

  it('disables Save when an unmounted stored change has no live saver, while allowing Don’t save and Cancel', async () => {
    const { guard, stored, fallbackTitles, coordinator, keepSlot } = createHarness()
    fallbackTitles.set('art-bg', 'Background Sheet')
    keepSlot('art-bg', 'sheet')

    const leave = vi.fn()
    expect(coordinator.guardLeave('art-bg', leave)).toBe(false)
    expect(guard.getSnapshot().pending).toMatchObject({
      name: 'Background Sheet',
      saveDisabled: true,
    })

    // Save stays blocked while Don't save clears the stored entry and leaves.
    await guard.answer('save')
    expect(leave).not.toHaveBeenCalled()
    expect(guard.getSnapshot().pending?.name).toBe('Background Sheet')

    await guard.answer('discard')
    expect(leave).toHaveBeenCalledTimes(1)
    expect(stored.has('art-bg')).toBe(false)
  })

  it('uses shared common.unsaved copy and removes legacy artifacts.viewer.leaveUnsaved', () => {
    expect(zhCommon.unsaved.title).toBe('要保存对「{{name}}」的更改吗？')
    expect(zhCommon.unsaved.dontSave).toBe('不保存')
    expect(zhCommon.unsaved.save).toBe('保存')
    expect(enCommon.unsaved.title).toBe('Save changes to “{{name}}”?')
    expect(enCommon.unsaved.dontSave).toBe('Don’t save')
    expect(enCommon.unsaved.save).toBe('Save')
    expect('leaveUnsaved' in zhArtifacts.viewer).toBe(false)
    expect('leaveUnsaved' in enArtifacts.viewer).toBe(false)
  })
})
