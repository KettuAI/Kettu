import { describe, expect, it } from 'vitest'
import { assertKeepsAgent } from './external-sessions'

describe('assertKeepsAgent', () => {
  it('moves no conversation of an external account to an agent of this computer', () => {
    expect(() => assertKeepsAgent({ agentId: 'claude-code~work' })).not.toThrow()
    expect(() => assertKeepsAgent({ agentId: 'external~cue-0123456789ab' })).toThrow(
      'external account',
    )
  })
})
