import { errorMessage } from '@renderer/lib/host'
import { dispatchGoalAction } from '@renderer/lib/remote-session-compat'

/** Dispatches a Pause or Cancel Goal action from composer Stop / Esc controls. */
export function runGoalStopAction(
  sessionId: string,
  action: 'pause' | 'cancel',
  onError?: (message: string) => void,
): void {
  void dispatchGoalAction(sessionId, action).catch((reason: unknown) => {
    onError?.(errorMessage(reason))
  })
}
