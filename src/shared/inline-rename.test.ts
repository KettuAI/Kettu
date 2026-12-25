import { describe, expect, it } from 'vitest'
import { resolveInlineRenameValue } from './inline-rename'

describe('resolveInlineRenameValue (#11320)', () => {
  it('skips saving when the user leaves an untouched rename field after the live title changed', () => {
    expect(
      resolveInlineRenameValue({
        value: 'New session',
        openedWith: 'New session',
        current: 'Auto-generated session title',
        allowEmpty: true,
      }),
    ).toEqual({ commit: false })

    // Whitespace around the untouched opening title also counts as unchanged.
    expect(
      resolveInlineRenameValue({
        value: '  Build feature  ',
        openedWith: 'Build feature',
        current: 'Build auth',
      }),
    ).toEqual({ commit: false })
  })

  it('skips saving when cancelled, empty without allowEmpty, or matching the current title', () => {
    expect(
      resolveInlineRenameValue({
        value: null,
        openedWith: 'Old',
        current: 'Old',
        allowEmpty: true,
      }),
    ).toEqual({ commit: false })

    expect(
      resolveInlineRenameValue({
        value: '   ',
        openedWith: 'Task title',
        current: 'Task title',
        allowEmpty: false,
      }),
    ).toEqual({ commit: false })

    expect(
      resolveInlineRenameValue({
        value: 'Updated elsewhere',
        openedWith: 'Old',
        current: 'Updated elsewhere',
        allowEmpty: true,
      }),
    ).toEqual({ commit: false })

    // Untouched empty step suffix does not commit.
    expect(
      resolveInlineRenameValue({
        value: '',
        openedWith: '',
        current: 'Generated suffix',
        allowEmpty: true,
      }),
    ).toEqual({ commit: false })
  })

  it('commits when the user typed a new title or intentionally cleared a custom title', () => {
    expect(
      resolveInlineRenameValue({
        value: '  Custom title  ',
        openedWith: 'New session',
        current: 'Auto-generated session title',
        allowEmpty: true,
      }),
    ).toEqual({ commit: true, value: 'Custom title' })

    expect(
      resolveInlineRenameValue({
        value: '',
        openedWith: 'Custom title',
        current: 'Custom title',
        allowEmpty: true,
      }),
    ).toEqual({ commit: true, value: '' })
  })
})
