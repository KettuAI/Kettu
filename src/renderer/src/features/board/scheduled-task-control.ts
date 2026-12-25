import { useCallback } from 'react'
import type { TFunction } from 'i18next'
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
import { scheduledTime } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'
import { useSessionsStore } from '@renderer/stores/sessions'

export type TaskStopControlMode = 'stop' | 'ask_agent' | 'restart' | 'guidance' | 'unsupported'

export type TaskGuidanceMessage =
  | {
      key:
        | 'actions.stopScheduleGuidance'
        | 'actions.stopScheduleGuidanceShort'
        | 'actions.stopSchedulePersistedGuidance'
        | 'actions.stopSchedulePersistedGuidanceShort'
        | 'actions.stopScheduleQuotaGuidance'
        | 'actions.stopScheduleQuotaGuidanceShort'
        | 'actions.stopScheduleQuotaPersisted'
        | 'actions.stopScheduleQuotaPersistedShort'
      params?: undefined
    }
  | {
      key:
        | 'actions.stopScheduleQuotaGuidanceAt'
        | 'actions.stopScheduleQuotaPersistedAt'
        | 'actions.stopScheduleQuotaPersistedAtShort'
      params: { time: string }
    }

/** Translates a resolved guidance descriptor using the `board` i18n namespace. */
export function translateTaskGuidance(t: TFunction<'board'>, message: TaskGuidanceMessage): string {
  return message.params ? t(message.key, message.params) : t(message.key)
}

/**
 * Resolves the unified stop/cancel control for a background or scheduled task across the composer
 * dock, session board, command logs dialog, and Bot right panel:
 * - `native` / `process_tree` -> direct working stop/cancel button (works even when idle or limited)
 * - `ask_agent` (not quota-limited) -> working "Ask to cancel" button
 * - `ask_agent` (quota-limited) or `none` on a scheduled task -> working "Restart session" button
 *   ONLY when the scheduled task does NOT survive restart/resume (`!survivesRestart`) and restart
 *   is supported (zero LLM calls); otherwise plain-text guidance (never a disabled fake button).
 */
export function resolveTaskStopControl(options: {
  capability: BackgroundTaskStopCapability
  isScheduled: boolean
  survivesRestart?: boolean
  quotaLimited: boolean
  restartState: RestartOption['state'] | null
}): TaskStopControlMode {
  const { capability, isScheduled, survivesRestart = false, quotaLimited, restartState } = options
  if (capability === 'native' || capability === 'process_tree') return 'stop'
  if (capability === 'ask_agent' && !quotaLimited) return 'ask_agent'
  if (capability === 'ask_agent' || isScheduled) {
    if (!survivesRestart && (restartState === 'offered' || restartState === 'running')) {
      return 'restart'
    }
    return 'guidance'
  }
  return 'unsupported'
}

/** Resolves the localized plain-text guidance key (and optional reset time) when stopping is unavailable. */
export function resolveTaskGuidance(options: {
  survivesRestart: boolean
  quotaLimited: boolean
  quotaResetsAt: number | null
  now: number
  short?: boolean
}): TaskGuidanceMessage {
  const { survivesRestart, quotaLimited, quotaResetsAt, now, short = false } = options
  const resetTime =
    quotaResetsAt !== null && Number.isFinite(quotaResetsAt) && quotaResetsAt > now
      ? scheduledTime(quotaResetsAt, now)
      : null
  if (quotaLimited) {
    if (survivesRestart) {
      if (resetTime) {
        return {
          key: short
            ? 'actions.stopScheduleQuotaPersistedAtShort'
            : 'actions.stopScheduleQuotaPersistedAt',
          params: { time: resetTime },
        }
      }
      return {
        key: short
          ? 'actions.stopScheduleQuotaPersistedShort'
          : 'actions.stopScheduleQuotaPersisted',
      }
    }
    if (!short && resetTime) {
      return {
        key: 'actions.stopScheduleQuotaGuidanceAt',
        params: { time: resetTime },
      }
    }
    return {
      key: short ? 'actions.stopScheduleQuotaGuidanceShort' : 'actions.stopScheduleQuotaGuidance',
    }
  }
  if (survivesRestart) {
    return {
      key: short
        ? 'actions.stopSchedulePersistedGuidanceShort'
        : 'actions.stopSchedulePersistedGuidance',
    }
  }
  return {
    key: short ? 'actions.stopScheduleGuidanceShort' : 'actions.stopScheduleGuidance',
  }
}

export interface TaskStopControlState {
  mode: TaskStopControlMode
  capability: BackgroundTaskStopCapability
  isScheduled: boolean
  survivesRestart: boolean
  quotaLimited: boolean
  quotaResetsAt: number | null
  guidanceShort: TaskGuidanceMessage
  guidanceFull: TaskGuidanceMessage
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
  explicitSurvivesRestart?: boolean,
): TaskStopControlState {
  const summary = useSessionsStore((s) => (sessionId ? (s.byId[sessionId] ?? null) : null))
  const restartOption = useRestartOption(summary)
  const now = useNow()
  const capability =
    explicitCapability ?? (task ? backgroundTaskStopCapability(task as BackgroundTaskView) : 'none')
  const isScheduled = explicitScheduled ?? (task ? isScheduledTask(task) : false)
  const survivesRestart = explicitSurvivesRestart ?? task?.schedule?.survivesRestart === true
  const quotaLimited = isQuotaLimitedTurn(summary?.lastTurn, now)
  const rawResetsAt =
    summary?.lastTurn?.reason === 'limit' ? summary.lastTurn.limit?.resetsAt : null
  const quotaResetsAt =
    typeof rawResetsAt === 'number' && Number.isFinite(rawResetsAt) && rawResetsAt > now
      ? rawResetsAt
      : null
  const restartState = restartOption?.state ?? null
  const mode = resolveTaskStopControl({
    capability,
    isScheduled,
    survivesRestart,
    quotaLimited,
    restartState,
  })
  const guidanceShort = resolveTaskGuidance({
    survivesRestart,
    quotaLimited,
    quotaResetsAt,
    now,
    short: true,
  })
  const guidanceFull = resolveTaskGuidance({
    survivesRestart,
    quotaLimited,
    quotaResetsAt,
    now,
    short: false,
  })
  const onRestart = useCallback(() => {
    if (summary && restartState === 'offered') void askRestart(summary)
  }, [summary, restartState])
  return {
    mode,
    capability,
    isScheduled,
    survivesRestart,
    quotaLimited,
    quotaResetsAt,
    guidanceShort,
    guidanceFull,
    restarting: restartState === 'running',
    summary,
    onRestart,
  }
}
