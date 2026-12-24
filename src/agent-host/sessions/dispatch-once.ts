// A task the user delegated to another computer, which one sent again must not start twice.

import type {
  RemoteDispatchParams,
  RemoteDispatchResult,
  RemoteSessionInspect,
} from '@shared/host-dispatch'
import type { Sends } from '../sends'

/**
 * Runs the delegation unless one with its id ran, whose card and session it then answers with. One
 * that failed runs again with its id, by which the target computer knows the session it made.
 */
export function dispatchOnce(
  sends: Sends,
  params: RemoteDispatchParams,
  host: {
    dispatch(): Promise<RemoteDispatchResult>
    inspect(hostId: string, sessionId: string): Promise<RemoteSessionInspect>
  },
): Promise<RemoteDispatchResult> {
  const { originSessionId, targetHostId, requestId } = params
  const again = async (answer: string | null): Promise<RemoteDispatchResult> => {
    const made = JSON.parse(answer!) as RemoteDispatchResult
    if (targetHostId === null) return made
    const now = await host.inspect(targetHostId, made.summary.id).catch(() => null)
    return now ? { ...made, summary: { ...made.summary, ...now.summary } } : made
  }
  return sends.onceFor(originSessionId, requestId, host.dispatch, again, (made) =>
    JSON.stringify(made),
  )
}
