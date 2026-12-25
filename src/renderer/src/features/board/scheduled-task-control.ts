import { useCallback } from 'react'
import type { SessionSummary } from '@shared/agent-host'
import { isQuotaLimitedTurn, isScheduledTask } from '@shared/scheduled-tasks'
import {
  backgroundTaskStopCapability,
  type BackgroundTaskStopCapability,
  type BackgroundTaskView,
} from '@shared/thread'
import {
  askRestart,
  useRestartOption,
  type RestartOption,
} from '@renderer/features/sidebar/restart-model'
import { useNow } from '@renderer/lib/use-now'
import { useSessionsStore } from '@renderer/stores/sessions'

export type TaskStopControlMode = 'stop' | 'ask_agent' | 'restart' | 'guidance' | 'unsupported'

/**
 * Resolves the unified stop/cancel control for a background or scheduled task across the composer
 * dock, session board, command logs dialog, and Bot right panel:
 * - `native` / `process_tree` -> direct working stop/cancel button (works even when idle or limited)
 * - `ask_agent` (not quota-limited) -> working "Ask to cancel" button
 * - `ask_agent` (quota-limited) or `none` on a scheduled task -> working "Restart session" button
 *   when restart is supported (zero LLM calls), otherwise plain-text guidance (never a disabled
 *   fake button).
 */
export function resolveTaskStopControl(options: {
  capability: BackgroundTaskStopCapability
  isScheduled: boolean
  quotaLimited: boolean
  restartState: RestartOption['state'] | null
}): TaskStopControlMode {
  const { capability, isScheduled, quotaLimited, restartState } = options
  if (capability === 'native' || capability === 'process_tree') return 'stop'
  if (capability === 'ask_agent' && !quotaLimited) return 'ask_agent'
  if (capability === 'ask_agent' || isScheduled) {
    if (restartState === 'offered' || restartState === 'running') return 'restart'
    return 'guidance'
  }
  return 'unsupported'
}

export interface TaskStopControlState {
  mode: TaskStopControlMode
  capability: BackgroundTaskStopCapability
  isScheduled: boolean
  quotaLimited: boolean
  restarting: boolean
  summary: SessionSummary | null
  onRestart: () => void
}

/** Hook returning the resolved stop/cancel/restart control state for a task in `sessionId`. */
export function useTaskStopAction(
  sessionId: string,
  task: Pick<BackgroundTaskView, 'stopCapability' | 'schedule' | 'kind'> | null,
  explicitCapability?: BackgroundTaskStopCapability,
  explicitScheduled?: boolean,
): TaskStopControlState {
  const summary = useSessionsStore((s) => (sessionId ? (s.byId[sessionId] ?? null) : null))
  const restartOption = useRestartOption(summary)
  const now = useNow()
  const capability =
    explicitCapability ?? (task ? backgroundTaskStopCapability(task as BackgroundTaskView) : 'none')
  const isScheduled = explicitScheduled ?? (task ? isScheduledTask(task) : false)
  const quotaLimited = isQuotaLimitedTurn(summary?.lastTurn, now)
  const restartState = restartOption?.state ?? null
  const mode = resolveTaskStopControl({ capability, isScheduled, quotaLimited, restartState })
  const onRestart = useCallback(() => {
    if (summary && restartState === 'offered') void askRestart(summary)
  }, [summary, restartState])
  return {
    mode,
    capability,
    isScheduled,
    quotaLimited,
    restarting: restartState === 'running',
    summary,
    onRestart,
  }
}
