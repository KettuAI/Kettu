// Shared routine failure run rows for both InboxMessageView and WaitingRoutineReader.
// Shows up to two clickable rows: the latest failed run ("Last night's run  03:00, ran 4 s")
// and the latest succeeded run ("Last succeeded  Fri 03:00", omitted when never succeeded).

import type { TFunction } from 'i18next'
import {
  FAILED_RUN_STATUSES,
  type RoutineRun,
  type RoutineView,
  type RunDigest,
} from '@shared/routines'
import { runStatus } from '@renderer/features/routines/model'
import { formatInboxDuration, formatRoutineRunTime } from './time-format'

export interface RoutineFailureRunSpec {
  id: string
  label: string
  detail: string
  tone?: 'bad'
  sessionId: string | null
}

function startOfLocalDay(ts: number): number {
  const d = new Date(ts)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

function failedRunLabel(at: number, now: number, t: TFunction<'overview'>): string {
  if (!Number.isFinite(at) || at <= 0) return t('inbox.routineRuns.latestFailed')
  const date = new Date(at)
  const todayStart = startOfLocalDay(now)
  const dayStart = startOfLocalDay(at)
  const diffDays = Math.round((todayStart - dayStart) / (24 * 60 * 60 * 1000))
  const hour = date.getHours()
  if ((diffDays === 0 && hour < 6) || (diffDays === 1 && hour >= 18)) {
    return t('inbox.routineRuns.lastNight')
  }
  if (diffDays === 0) return t('inbox.routineRuns.today')
  return t('inbox.routineRuns.latestFailed')
}

function runTimestampOf(run: RunDigest): number {
  return run.endedAt ?? run.startedAt ?? run.scheduledFor ?? 0
}

function runDurationMsOf(run: RunDigest): number {
  if (typeof run.workingMs === 'number' && run.workingMs > 0) return run.workingMs
  if (
    typeof run.startedAt === 'number' &&
    typeof run.endedAt === 'number' &&
    run.endedAt > run.startedAt
  ) {
    return run.endedAt - run.startedAt
  }
  return 0
}

/**
 * Merges live fetched runs with the routine's summary (`lastRun` + `recent`) and builds the
 * canonical clickable rows for routine failure reading views. Never fabricates a succeeded row.
 */
export function buildRoutineFailureRunSpecs(
  routine: RoutineView | null | undefined,
  fetchedRuns: readonly RoutineRun[] | null | undefined,
  locale: string,
  now: number,
  t: TFunction<'overview'>,
): RoutineFailureRunSpec[] {
  const byId = new Map<string, RunDigest>()
  for (const run of fetchedRuns ?? []) byId.set(run.id, run)
  for (const run of routine?.recent ?? []) {
    if (!byId.has(run.id)) byId.set(run.id, run)
  }
  if (routine?.lastRun && !byId.has(routine.lastRun.id)) {
    byId.set(routine.lastRun.id, routine.lastRun)
  }

  const ordered = [...byId.values()].sort(
    (a, b) => runTimestampOf(b) - runTimestampOf(a) || b.id.localeCompare(a.id),
  )

  const latestFailed = ordered.find((r) => FAILED_RUN_STATUSES.includes(r.status)) ?? null
  const latestSucceeded = ordered.find((r) => r.status === 'succeeded') ?? null

  const out: RoutineFailureRunSpec[] = []

  if (latestFailed) {
    const at = runTimestampOf(latestFailed)
    const timeStr = formatRoutineRunTime(at, locale, now)
    const durMs = runDurationMsOf(latestFailed)
    const detail =
      timeStr && durMs > 0
        ? t('inbox.routineRuns.ranDuration', {
            time: timeStr,
            duration: formatInboxDuration(durMs, locale),
          })
        : timeStr || runStatus(latestFailed)
    out.push({
      id: latestFailed.id,
      label: failedRunLabel(at, now, t),
      detail,
      tone: 'bad',
      sessionId: latestFailed.sessionId,
    })
  }

  if (latestSucceeded) {
    const at = runTimestampOf(latestSucceeded)
    out.push({
      id: latestSucceeded.id,
      label: t('inbox.routineRuns.lastSucceeded'),
      detail: formatRoutineRunTime(at, locale, now) || runStatus(latestSucceeded),
      sessionId: latestSucceeded.sessionId,
    })
  }

  // Fallback when a routine is waiting/interrupted with no failed/succeeded runs yet:
  // use localized `runStatus(run)`, never raw internal status identifiers.
  if (out.length === 0 && ordered.length > 0) {
    for (const run of ordered.slice(0, 2)) {
      const at = runTimestampOf(run)
      out.push({
        id: run.id,
        label: runStatus(run),
        detail: formatRoutineRunTime(at, locale, now),
        tone: FAILED_RUN_STATUSES.includes(run.status) ? 'bad' : undefined,
        sessionId: run.sessionId,
      })
    }
  }

  return out
}
