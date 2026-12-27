// Classification of failures during a pending session rewind cut.

import { AgentRequestError, RewindPointMissingError, RewindUnsupportedError } from '../connection'
import type { HostError } from '../errors'

/**
 * Whether a failed rewind cut is transient (connection closed, agent unavailable, sign-in
 * required, busy, or explicitly cancelled/aborted) so the pending rewind should stay in place for
 * a retry or manual Put back. Non-transient failures (such as unreadable/corrupted history, RPC
 * rejections, or internal errors) would otherwise fail again on every subsequent send, so callers
 * restore the set-aside turns and clear the pending rewind instead.
 */
export function shouldPreservePendingRewind(error: unknown, mapped: HostError): boolean {
  if (error instanceof RewindPointMissingError || error instanceof RewindUnsupportedError) {
    return false
  }
  if (error instanceof AgentRequestError && error.kind === 'closed') {
    return true
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return true
  }
  return (
    mapped.code === 'agent_unavailable' || mapped.code === 'auth_required' || mapped.code === 'busy'
  )
}
