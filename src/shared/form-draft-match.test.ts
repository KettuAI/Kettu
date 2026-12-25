import { describe, expect, it } from 'vitest'
import { resolveCreateCompletion, sameFormDraft } from './form-draft-match'

describe('sameFormDraft', () => {
  it('compares primitives, nested objects, arrays, and optional undefined fields structurally', () => {
    const a = {
      name: 'First',
      schedule: { kind: 'weekly', days: [1, 3, 5], time: '09:00' },
      grants: [{ kind: 'project', path: '/a', level: 'read' }],
      deliverTo: undefined,
    }
    const b = {
      grants: [{ level: 'read', path: '/a', kind: 'project' }],
      schedule: { time: '09:00', kind: 'weekly', days: [1, 3, 5] },
      name: 'First',
    }
    expect(sameFormDraft(a, b)).toBe(true)
    expect(sameFormDraft(a, { ...b, name: 'Second' })).toBe(false)
    expect(sameFormDraft(a, { ...b, schedule: { ...b.schedule, days: [1, 3] } })).toBe(false)
    expect(sameFormDraft(a, { ...b, grants: [] })).toBe(false)
    expect(sameFormDraft({ a: 1 }, [{ a: 1 }])).toBe(false)
    expect(sameFormDraft(null, {})).toBe(false)
  })
})

describe('resolveCreateCompletion (#11397)', () => {
  const first = { name: 'First', role: 'First role.', tags: ['a'] }
  const firstCopy = { name: 'First', role: 'First role.', tags: ['a'] }
  const second = { name: 'Second', role: 'Second role.', tags: ['a'] }

  it('clears the stored draft and navigates when still on the unchanged initiating form', () => {
    expect(
      resolveCreateCompletion({
        mounted: true,
        submitted: first,
        current: firstCopy,
        storedDraft: firstCopy,
      }),
    ).toEqual({ clearStoredDraft: true, navigate: true })
  })

  it('navigates without needing to drop a draft when submitting an untouched prefilled form', () => {
    expect(
      resolveCreateCompletion({
        mounted: true,
        submitted: first,
        current: firstCopy,
        storedDraft: null,
      }),
    ).toEqual({ clearStoredDraft: false, navigate: true })
  })

  it('clears the stale draft without navigating when the user left the form without editing', () => {
    expect(
      resolveCreateCompletion({
        mounted: false,
        submitted: first,
        current: first,
        storedDraft: firstCopy,
      }),
    ).toEqual({ clearStoredDraft: true, navigate: false })
  })

  it('preserves a newer stored draft and skips navigation when the user reopened and edited', () => {
    expect(
      resolveCreateCompletion({
        mounted: false,
        submitted: first,
        current: first,
        storedDraft: second,
      }),
    ).toEqual({ clearStoredDraft: false, navigate: false })
  })

  it('preserves in-place edits and skips navigation when the user edited the mounted form', () => {
    expect(
      resolveCreateCompletion({
        mounted: true,
        submitted: first,
        current: second,
        storedDraft: second,
      }),
    ).toEqual({ clearStoredDraft: false, navigate: false })
  })

  it('does not navigate when a different stored draft appeared even if current still matches', () => {
    expect(
      resolveCreateCompletion({
        mounted: true,
        submitted: first,
        current: firstCopy,
        storedDraft: second,
      }),
    ).toEqual({ clearStoredDraft: false, navigate: false })
  })
})
