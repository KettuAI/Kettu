import { describe, expect, it } from 'vitest'
import { agentError } from '../agent-manager/errors'
import { AgentRequestError, RewindPointMissingError, RewindUnsupportedError } from '../connection'
import { HostError } from '../errors'
import { shouldPreservePendingRewind } from './rewind-failure'

describe('shouldPreservePendingRewind', () => {
  it('preserves pending rewind for transient connection, auth, busy, and cancel failures', () => {
    const closed = new AgentRequestError('closed', 'connection closed')
    expect(shouldPreservePendingRewind(closed, agentError(closed))).toBe(true)

    const unavailable = new HostError('agent_unavailable', 'Agent exited')
    expect(shouldPreservePendingRewind(unavailable, agentError(unavailable))).toBe(true)

    const auth = new AgentRequestError('auth_required', 'Sign in expired')
    expect(shouldPreservePendingRewind(auth, agentError(auth))).toBe(true)

    const busy = new HostError('busy', 'Session is busy')
    expect(shouldPreservePendingRewind(busy, agentError(busy))).toBe(true)

    const aborted = new Error('aborted')
    aborted.name = 'AbortError'
    expect(shouldPreservePendingRewind(aborted, agentError(aborted))).toBe(true)
  })

  it('clears pending rewind for non-transient errors that would otherwise block every future send', () => {
    const stringLen = new RangeError('Invalid string length')
    expect(shouldPreservePendingRewind(stringLen, agentError(stringLen))).toBe(false)

    const rpcErr = new AgentRequestError('agent_error', 'revert failed', -32603)
    expect(shouldPreservePendingRewind(rpcErr, agentError(rpcErr))).toBe(false)

    const missing = new RewindPointMissingError('missing')
    expect(shouldPreservePendingRewind(missing, agentError(missing))).toBe(false)

    const unsupported = new RewindUnsupportedError('unsupported', 'subagent')
    expect(shouldPreservePendingRewind(unsupported, agentError(unsupported))).toBe(false)

    const restricted = new HostError('restricted', 'Unsupported')
    expect(shouldPreservePendingRewind(restricted, agentError(restricted))).toBe(false)
  })
})
