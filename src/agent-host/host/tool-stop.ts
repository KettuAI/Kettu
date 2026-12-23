// A stop another computer asks for: the session, what is under it, and the Bot work tied to it.

import type { BotManager } from '../bots/manager'
import type { SessionDispatcher } from '../session-dispatcher'
import type { ToolStopResult } from '../session-tools/types'
import type { SessionManager } from '../sessions'
import { stopSessionTree, withRemoteStops } from '../sessions/remote-cascade'

export async function stopForPairedHost(
  host: { sessions: SessionManager; dispatcher: SessionDispatcher; bots: BotManager },
  sessionId: string,
  cascade: boolean,
): Promise<ToolStopResult> {
  const { sessions, dispatcher, bots } = host
  const target = { callerSessionId: '', targetHostId: null, cascade }
  const stopId = bots.beginSessionStop({ ...target, sessionId })
  let outcome: ToolStopResult
  try {
    outcome = await stopSessionTree(sessions, dispatcher, sessionId, cascade)
  } catch (error) {
    bots.cancelSessionStop(stopId)
    throw error
  }
  const work = await bots.finishSessionStop({
    ...target,
    stopId,
    sessionIds: [sessionId, ...outcome.stoppedSessions.map((item) => item.id)],
  })
  return withRemoteStops(outcome, work)
}
