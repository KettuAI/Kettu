import { describe, expect, it, vi } from 'vitest'
import { createUnsavedGuardController } from './unsaved-guard'

describe('createUnsavedGuardController', () => {
  it('lets navigation proceed immediately when no registered editor is dirty', () => {
    const ctrl = createUnsavedGuardController()
    const proceed = vi.fn()
    ctrl.register({
      id: 'role',
      scope: 'settings',
      isDirty: () => false,
      getName: () => 'Code Reviewer',
      save: () => true,
    })

    expect(ctrl.hasDirty()).toBe(false)
    expect(ctrl.guard('settings', proceed)).toBe(true)
    expect(proceed).toHaveBeenCalledTimes(1)
    expect(ctrl.getSnapshot().pending).toBeNull()
  })

  it('intercepts navigation for dirty editors and supports cancel, discard, and save', async () => {
    const ctrl = createUnsavedGuardController()
    let dirty = true
    const save = vi.fn(async () => {
      dirty = false
      return true
    })
    ctrl.register({
      id: 'role',
      scope: 'settings',
      isDirty: () => dirty,
      getName: () => 'Code Reviewer',
      save,
    })

    expect(ctrl.hasDirty('settings')).toBe(true)
    expect(ctrl.hasDirty('main')).toBe(false)

    // 1. Cancel leaves editor in place.
    const nav1 = vi.fn()
    expect(ctrl.guard('settings', nav1)).toBe(false)
    expect(nav1).not.toHaveBeenCalled()
    expect(ctrl.getSnapshot().pending).toMatchObject({
      guardId: 'role',
      scope: 'settings',
      name: 'Code Reviewer',
      validationError: null,
      saving: false,
    })
    await ctrl.answer('cancel')
    expect(nav1).not.toHaveBeenCalled()
    expect(ctrl.getSnapshot().pending).toBeNull()

    // 2. Discard runs deferred navigation without re-prompting the same guard.
    const nav2 = vi.fn(() => {
      expect(ctrl.guard('settings', () => {})).toBe(true)
    })
    expect(ctrl.guard('settings', nav2)).toBe(false)
    await ctrl.answer('discard')
    expect(nav2).toHaveBeenCalledTimes(1)
    expect(save).not.toHaveBeenCalled()

    // 3. Save runs async save and proceeds only after save resolves true.
    const nav3 = vi.fn()
    expect(ctrl.guard('settings', nav3)).toBe(false)
    await ctrl.answer('save')
    expect(save).toHaveBeenCalledTimes(1)
    expect(nav3).toHaveBeenCalledTimes(1)
    expect(ctrl.getSnapshot().pending).toBeNull()
  })

  it('keeps user in editor when save returns false or throws', async () => {
    const ctrl = createUnsavedGuardController()
    const save = vi.fn(async () => false)
    ctrl.register({
      id: 'memory',
      scope: 'main',
      isDirty: () => true,
      getName: () => 'Release notes',
      save,
    })

    const proceed = vi.fn()
    expect(ctrl.guard('main', proceed)).toBe(false)
    await ctrl.answer('save')
    expect(save).toHaveBeenCalledTimes(1)
    expect(proceed).not.toHaveBeenCalled()
    expect(ctrl.getSnapshot().pending).toBeNull()

    const throwing = createUnsavedGuardController()
    throwing.register({
      id: 'memory',
      scope: 'main',
      isDirty: () => true,
      getName: () => 'Release notes',
      save: async () => {
        throw new Error('network error')
      },
    })
    const proceed2 = vi.fn()
    throwing.guard('main', proceed2)
    await throwing.answer('save')
    expect(proceed2).not.toHaveBeenCalled()
    expect(throwing.getSnapshot().pending).toBeNull()
  })

  it('blocks save when validation fails while keeping discard and cancel available', async () => {
    const ctrl = createUnsavedGuardController()
    const save = vi.fn(() => true)
    ctrl.register({
      id: 'role',
      scope: 'settings',
      isDirty: () => true,
      getName: () => 'New role',
      getValidationError: () => 'Enter a role name.',
      save,
    })

    const proceed = vi.fn()
    ctrl.guard('settings', proceed)
    expect(ctrl.getSnapshot().pending?.validationError).toBe('Enter a role name.')

    await ctrl.answer('save')
    expect(save).not.toHaveBeenCalled()
    expect(proceed).not.toHaveBeenCalled()
    expect(ctrl.getSnapshot().pending?.validationError).toBe('Enter a role name.')

    await ctrl.answer('discard')
    expect(proceed).toHaveBeenCalledTimes(1)
    expect(ctrl.getSnapshot().pending).toBeNull()
  })

  it('bypasses dirty guards via force or runWithoutGuard (footer Cancel semantics)', () => {
    const ctrl = createUnsavedGuardController()
    ctrl.register({
      id: 'role',
      scope: 'settings',
      isDirty: () => true,
      getName: () => 'Code Reviewer',
      save: () => true,
    })

    const forced = vi.fn()
    expect(ctrl.guard('settings', forced, { force: true })).toBe(true)
    expect(forced).toHaveBeenCalledTimes(1)

    const insideBypass = vi.fn()
    ctrl.runWithoutGuard(() => {
      expect(ctrl.guard('settings', insideBypass)).toBe(true)
    })
    expect(insideBypass).toHaveBeenCalledTimes(1)
    expect(ctrl.getSnapshot().pending).toBeNull()
  })

  it('still prompts a second dirty scope after discarding the first scope', async () => {
    const ctrl = createUnsavedGuardController()
    ctrl.register({
      id: 'role',
      scope: 'settings',
      isDirty: () => true,
      getName: () => 'Code Reviewer',
      save: () => true,
    })
    ctrl.register({
      id: 'memory',
      scope: 'main',
      isDirty: () => true,
      getName: () => 'Release notes',
      save: () => true,
    })

    const finalNav = vi.fn()
    const crossScopeNav = () => {
      ctrl.guard(['settings', 'main'], finalNav)
    }

    expect(ctrl.guard(['settings', 'main'], crossScopeNav)).toBe(false)
    expect(ctrl.getSnapshot().pending?.guardId).toBe('role')

    await ctrl.answer('discard')
    expect(finalNav).not.toHaveBeenCalled()
    expect(ctrl.getSnapshot().pending?.guardId).toBe('memory')

    await ctrl.answer('discard')
    expect(finalNav).toHaveBeenCalledTimes(1)
    expect(ctrl.getSnapshot().pending).toBeNull()
  })

  it('clears pending state when dirty reverts or the guard unregisters', () => {
    const ctrl = createUnsavedGuardController()
    let dirty = true
    const unregister = ctrl.register({
      id: 'role',
      scope: 'settings',
      isDirty: () => dirty,
      getName: () => 'Code Reviewer',
      save: () => true,
    })

    ctrl.guard('settings', () => {})
    expect(ctrl.getSnapshot().pending).not.toBeNull()

    dirty = false
    ctrl.notifyDirtyChange()
    expect(ctrl.getSnapshot().pending).toBeNull()
    expect(ctrl.getSnapshot().hasDirty).toBe(false)

    dirty = true
    ctrl.notifyDirtyChange()
    ctrl.guard('settings', () => {})
    expect(ctrl.getSnapshot().pending).not.toBeNull()

    unregister()
    expect(ctrl.getSnapshot().pending).toBeNull()
    expect(ctrl.getSnapshot().hasDirty).toBe(false)
  })

  it('aborts navigation when an editor stays dirty after save resolves (#6936, #6996)', async () => {
    const ctrl = createUnsavedGuardController()
    let savedBaseline = 'v0'
    let draft = 'v1'
    let resolveSave!: (ok: boolean) => void
    const save = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSave = resolve
        }),
    )
    ctrl.register({
      id: 'memory',
      scope: 'main',
      isDirty: () => draft !== savedBaseline,
      getName: () => 'Release notes',
      save,
    })

    const proceed = vi.fn()
    expect(ctrl.guard('main', proceed)).toBe(false)

    const pendingAnswer = ctrl.answer('save')
    expect(ctrl.getSnapshot().pending?.saving).toBe(true)

    // User keeps typing while the save for v1 is still in flight.
    savedBaseline = 'v1'
    draft = 'v2'
    resolveSave(true)
    await pendingAnswer

    expect(save).toHaveBeenCalledTimes(1)
    expect(proceed).not.toHaveBeenCalled()
    expect(ctrl.getSnapshot().pending).toBeNull()
    expect(ctrl.getSnapshot().hasDirty).toBe(true)

    // A later navigation still guards the new unsaved edits.
    expect(ctrl.guard('main', proceed)).toBe(false)
    expect(ctrl.getSnapshot().pending?.guardId).toBe('memory')
  })

  it('walks every dirty scope before running a direct proceed callback (#6995)', async () => {
    const ctrl = createUnsavedGuardController()
    let roleDirty = true
    let memoryDirty = true
    const saveRole = vi.fn(async () => {
      roleDirty = false
      return true
    })
    const saveMemory = vi.fn(async () => {
      memoryDirty = false
      return true
    })
    ctrl.register({
      id: 'role',
      scope: 'settings',
      isDirty: () => roleDirty,
      getName: () => 'Code Reviewer',
      save: saveRole,
    })
    ctrl.register({
      id: 'memory',
      scope: 'main',
      isDirty: () => memoryDirty,
      getName: () => 'Release notes',
      save: saveMemory,
    })

    // 1. Discarding the first scope prompts the second scope before calling proceed.
    const proceedAfterDiscard = vi.fn()
    expect(ctrl.guard(['settings', 'main'], proceedAfterDiscard)).toBe(false)
    expect(ctrl.getSnapshot().pending?.guardId).toBe('role')

    await ctrl.answer('discard')
    expect(proceedAfterDiscard).not.toHaveBeenCalled()
    expect(ctrl.getSnapshot().pending?.guardId).toBe('memory')

    await ctrl.answer('discard')
    expect(proceedAfterDiscard).toHaveBeenCalledTimes(1)
    expect(ctrl.getSnapshot().pending).toBeNull()

    // 2. Canceling the second prompt aborts the entire navigation and keeps both scopes protected.
    const proceedCanceled = vi.fn()
    expect(ctrl.guard(['settings', 'main'], proceedCanceled)).toBe(false)
    expect(ctrl.getSnapshot().pending?.guardId).toBe('role')

    await ctrl.answer('discard')
    expect(ctrl.getSnapshot().pending?.guardId).toBe('memory')

    await ctrl.answer('cancel')
    expect(proceedCanceled).not.toHaveBeenCalled()
    expect(ctrl.getSnapshot().pending).toBeNull()

    // 3. Saving each scope sequentially advances through all scopes before running proceed.
    const proceedAfterSave = vi.fn()
    expect(ctrl.guard(['settings', 'main'], proceedAfterSave)).toBe(false)
    expect(ctrl.getSnapshot().pending?.guardId).toBe('role')

    await ctrl.answer('save')
    expect(saveRole).toHaveBeenCalledTimes(1)
    expect(proceedAfterSave).not.toHaveBeenCalled()
    expect(ctrl.getSnapshot().pending?.guardId).toBe('memory')

    await ctrl.answer('save')
    expect(saveMemory).toHaveBeenCalledTimes(1)
    expect(proceedAfterSave).toHaveBeenCalledTimes(1)
    expect(ctrl.getSnapshot().pending).toBeNull()
  })

  it('aborts multi-scope navigation if the first editor stays dirty after save', async () => {
    const ctrl = createUnsavedGuardController()
    ctrl.register({
      id: 'role',
      scope: 'settings',
      isDirty: () => true,
      getName: () => 'Code Reviewer',
      save: async () => true,
    })
    ctrl.register({
      id: 'memory',
      scope: 'main',
      isDirty: () => true,
      getName: () => 'Release notes',
      save: async () => true,
    })

    const proceed = vi.fn()
    expect(ctrl.guard(['settings', 'main'], proceed)).toBe(false)
    expect(ctrl.getSnapshot().pending?.guardId).toBe('role')

    await ctrl.answer('save')
    expect(proceed).not.toHaveBeenCalled()
    expect(ctrl.getSnapshot().pending).toBeNull()
  })

  it('bypasses all discarded guards during proceed while still guarding multiple entries in one scope', async () => {
    const ctrl = createUnsavedGuardController()
    ctrl.register({
      id: 'main-a',
      scope: 'main',
      isDirty: () => true,
      getName: () => 'Memory A',
      save: () => true,
    })
    ctrl.register({
      id: 'main-b',
      scope: 'main',
      isDirty: () => true,
      getName: () => 'Memory B',
      save: () => true,
    })
    ctrl.register({
      id: 'settings-role',
      scope: 'settings',
      isDirty: () => true,
      getName: () => 'Code Reviewer',
      save: () => true,
    })

    const nestedDone = vi.fn()
    const proceed = vi.fn(() => {
      // Nested guards for already-discarded entries pass without re-prompting.
      expect(ctrl.guard(['settings', 'main'], nestedDone)).toBe(true)
    })

    expect(ctrl.guard(['settings', 'main'], proceed)).toBe(false)
    expect(ctrl.getSnapshot().pending?.guardId).toBe('settings-role')

    await ctrl.answer('discard')
    expect(proceed).not.toHaveBeenCalled()
    expect(ctrl.getSnapshot().pending?.guardId).toBe('main-a')

    await ctrl.answer('discard')
    expect(proceed).not.toHaveBeenCalled()
    expect(ctrl.getSnapshot().pending?.guardId).toBe('main-b')

    await ctrl.answer('discard')
    expect(proceed).toHaveBeenCalledTimes(1)
    expect(nestedDone).toHaveBeenCalledTimes(1)
    expect(ctrl.getSnapshot().pending).toBeNull()
  })

  it('re-checks a previously saved scope if it becomes dirty again before the second scope finishes', async () => {
    const ctrl = createUnsavedGuardController()
    let roleDirty = true
    let memoryDirty = true
    ctrl.register({
      id: 'role',
      scope: 'settings',
      isDirty: () => roleDirty,
      getName: () => 'Code Reviewer',
      save: async () => {
        roleDirty = false
        return true
      },
    })
    ctrl.register({
      id: 'memory',
      scope: 'main',
      isDirty: () => memoryDirty,
      getName: () => 'Release notes',
      save: async () => {
        memoryDirty = false
        return true
      },
    })

    const proceed = vi.fn()
    expect(ctrl.guard(['settings', 'main'], proceed)).toBe(false)
    expect(ctrl.getSnapshot().pending?.guardId).toBe('role')

    await ctrl.answer('save')
    expect(ctrl.getSnapshot().pending?.guardId).toBe('memory')

    // First scope becomes dirty again before the second scope completes.
    roleDirty = true
    await ctrl.answer('save')
    expect(proceed).not.toHaveBeenCalled()
    expect(ctrl.getSnapshot().pending?.guardId).toBe('role')

    await ctrl.answer('save')
    expect(proceed).toHaveBeenCalledTimes(1)
    expect(ctrl.getSnapshot().pending).toBeNull()
  })
})
