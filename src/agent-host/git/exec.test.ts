import { describe, expect, it } from 'vitest'
import { CHILD_ENV } from './exec'

describe('CHILD_ENV', () => {
  it('uses GLAB_NO_PROMPT instead of deprecated NO_PROMPT', () => {
    expect(CHILD_ENV.GLAB_NO_PROMPT).toBe('1')
    expect(CHILD_ENV.NO_PROMPT).toBeUndefined()
  })
})
