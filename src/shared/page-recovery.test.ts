import { describe, expect, it, vi } from 'vitest'
import { consumePageRecoveryHash, isPageRecoveryHash, PAGE_RECOVERY_HASH } from './page-recovery'

describe('page-recovery shared helpers', () => {
  it('recognizes the recovery hash with or without a leading #', () => {
    expect(isPageRecoveryHash(`#${PAGE_RECOVERY_HASH}`)).toBe(true)
    expect(isPageRecoveryHash(PAGE_RECOVERY_HASH)).toBe(true)
    expect(isPageRecoveryHash('')).toBe(false)
    expect(isPageRecoveryHash('#other')).toBe(false)
  })

  it('consumes #page-recovery once and strips it via history.replaceState', () => {
    const loc = { hash: `#${PAGE_RECOVERY_HASH}`, pathname: '/index.html', search: '?v=1' }
    const replaceState = vi.fn(() => {
      loc.hash = ''
    })

    expect(consumePageRecoveryHash(loc, { replaceState })).toBe(true)
    expect(replaceState).toHaveBeenCalledWith(null, '', '/index.html?v=1')
    expect(consumePageRecoveryHash(loc, { replaceState })).toBe(false)
  })

  it('returns false without touching history on normal loads', () => {
    const replaceState = vi.fn()
    expect(consumePageRecoveryHash({ hash: '', pathname: '/', search: '' }, { replaceState })).toBe(
      false,
    )
    expect(replaceState).not.toHaveBeenCalled()
  })

  it('still returns true if history.replaceState throws', () => {
    const replaceState = vi.fn(() => {
      throw new Error('SecurityError')
    })
    expect(
      consumePageRecoveryHash(
        { hash: `#${PAGE_RECOVERY_HASH}`, pathname: '/index.html', search: '' },
        { replaceState },
      ),
    ).toBe(true)
  })
})
