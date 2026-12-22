import { describe, expect, it } from 'vitest'
import { permissionSource, type PermissionSource } from './permission-source'

const READ = { level: 'read', web: true } as const

function source(changes: Partial<PermissionSource>): PermissionSource {
  return {
    record: { origin: 'user' },
    scope: null,
    mode: 'default',
    ranked: true,
    policyReplaced: () => false,
    ...changes,
  }
}

describe('permissionSource', () => {
  it('tells the scope Kettu answers in, or that the mode alone decides', () => {
    expect(permissionSource(source({}))).toEqual({ scope: null })
    expect(permissionSource(source({ record: { origin: 'bot_main' }, scope: READ }))).toEqual({
      scope: READ,
    })
  })

  it('tells nothing while other rules answer', () => {
    const policy = { source: 'explicit', level: 'auto' } as const
    const started = { origin: 'user', startedBy: 's-1', permissionPolicy: policy } as const
    expect(permissionSource(source({ record: { origin: 'task' } }))).toBeUndefined()
    expect(permissionSource(source({ record: { origin: 'routine' }, scope: READ }))).toBeUndefined()
    expect(
      permissionSource(source({ record: { origin: 'bot_work' }, scope: READ, passing: true })),
    ).toBeUndefined()
    // An agent Kettu does not answer for runs that turn in its narrower mode alone.
    expect(permissionSource(source({ passing: true }))).toBeUndefined()
    // Nor does one that may do more than the session.
    expect(permissionSource(source({ passing: true, mode: 'full-access' }))).toBeUndefined()
    expect(
      permissionSource(source({ record: { origin: 'bot_work', sessionAlwaysAllow: true } })),
    ).toBeUndefined()
    expect(permissionSource(source({ record: started, ranked: false }))).toBeUndefined()
    expect(permissionSource(source({ record: started }))).toEqual({ scope: null })
    expect(
      permissionSource(source({ record: started, ranked: false, policyReplaced: () => true })),
    ).toEqual({ scope: null })
  })

  it('lets Full access stand whatever else holds', () => {
    const record = { origin: 'user', sessionAlwaysAllow: true } as const
    expect(permissionSource(source({ record, mode: 'full-access' }))).toEqual({ scope: null })
  })
})
