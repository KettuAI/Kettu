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
})
