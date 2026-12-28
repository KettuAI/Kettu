import { errorMessage, host } from '@renderer/lib/host'

/** Dispatches a Pause or Cancel Goal action from composer Stop / Esc controls. */
export function runGoalStopAction(
  sessionId: string,
  action: 'pause' | 'cancel',
  onError?: (message: string) => void,
): void {
  void host('sessions.goalAction', { sessionId, action }).catch((reason: unknown) => {
    onError?.(errorMessage(reason))
  })
}
