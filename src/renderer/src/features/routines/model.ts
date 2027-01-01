// How routines, their schedules and their runs read in the interface.

import type { AgentOptions, Project } from '@shared/agent-host'
import { decodeProviderModelChoice, providerEffortOptionId } from '@shared/agent-providers'
import { harnessOf } from '@shared/agents'
import { keptRunsFields, keptRunsOf } from '@shared/kept-runs'
import { markdownFirstLine } from '@shared/markdown-line'
import {
  FAILED_RUN_STATUSES,
  ROUTINE_NAME_CHARS,
  type Routine,
  type RoutineDraft,
  type RoutineOption,
  type RoutineRun,
  type RoutineView,
  type RunDigest,
  type RunStatus,
  type RunView,
  type Schedule,
  runDigest,
} from '@shared/routines'
import type { RoutineWaitReason } from '@shared/routine-wait'
import type { AgentId } from '@shared/thread'
import { startConfig, startValues } from '@renderer/features/session/new-session/start-options'
import { limitPhrase, shortDuration } from '@renderer/lib/format'
import { currentLocale, i18n } from '@renderer/lib/i18n'
import type { OptionValues } from '@renderer/stores/agent-options'
import { routineHost } from '@renderer/lib/host'
import { agentName, agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { nextRuns, scheduleWords as sharedScheduleWords, validateSchedule } from '@shared/schedule'
import { routineUnseenKind, type RoutineSignal } from './signal'

export {
  routineUnseenCount,
  routineUnseenKind,
  runningRoutinesCount,
  strongestSignal,
  type RoutineSignal,
  type RoutineUnseenKind,
} from './signal'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const formatters = new Map<string, ReturnType<typeof makeFormatters>>()

function makeFormatters(locale: string) {
  return {
    weekday: new Intl.DateTimeFormat(locale, { weekday: 'short' }),
    monthDay: new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }),
    monthDayYear: new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    }),
    weekdayDate: new Intl.DateTimeFormat(locale, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
    }),
    weekdayDateYear: new Intl.DateTimeFormat(locale, {
      weekday: 'short',
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    }),
    clock: new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }),
  }
}

function format(): ReturnType<typeof makeFormatters> {
  const locale = i18n.language
  let made = formatters.get(locale)
  if (!made) formatters.set(locale, (made = makeFormatters(locale)))
  return made
}

/** A schedule in words: "Weekdays at 9:00 AM", "Every 2 hours", "Cron 0 9 * * 1". */
export function scheduleWords(schedule: Schedule): string {
  const translate = i18n.t.bind(i18n) as (
    key: string,
    params?: Record<string, string | number>,
  ) => string
  return sharedScheduleWords(
    schedule,
    (key, params) => translate(`routines:${key}`, params),
    currentLocale(),
  )
}

export function clockTime(at: number): string {
  return format().clock.format(at)
}

/** Days from `now`'s day to `at`'s, in local time: 0 today, 1 tomorrow, -1 yesterday. */
function dayDelta(at: number, now: number): number {
  const day = (t: number): number => new Date(t).setHours(0, 0, 0, 0)
  // Rounded, since a day across a clock change is not 24 hours.
  return Math.round((day(at) - day(now)) / DAY)
}

/** A time as a sentence names it: "Today, 9:00 AM", "Tomorrow, 9:00 AM", "Mon, 9:00 AM". */
export function dayTime(at: number, now = Date.now()): string {
  const days = dayDelta(at, now)
  const time = format().clock.format(at)
  if (days === 0) return i18n.t('routines:when.today', { time })
  if (days === 1) return i18n.t('routines:when.tomorrow', { time })
  if (days > 1 && days <= 6) {
    return i18n.t('routines:when.weekday', { weekday: format().weekday.format(at), time })
  }
  const date =
    new Date(at).getFullYear() === new Date(now).getFullYear()
      ? format().monthDay.format(at)
      : format().monthDayYear.format(at)
  return i18n.t('routines:when.date', { date, time })
}

/** A day by its weekday and date, "Fri, Oct 30", with the year when it is not this one. */
export function dayDate(at: number, now = Date.now()): string {
  return new Date(at).getFullYear() === new Date(now).getFullYear()
    ? format().weekdayDate.format(at)
    : format().weekdayDateYear.format(at)
}

/** A day and time that keeps its date however near it is: "Wed, Oct 28, 9:00 AM". */
export function dateTime(at: number, now = Date.now()): string {
  return i18n.t('routines:when.date', { date: dayDate(at, now), time: format().clock.format(at) })
}

/** A run's day and time: "Today, 9:00 AM", "Yesterday, 10:58 PM", "Wed, Oct 28, 9:00 AM". */
export function runDay(at: number, now = Date.now()): string {
  const days = dayDelta(at, now)
  const time = format().clock.format(at)
  if (days === 0) return i18n.t('routines:when.today', { time })
  if (days === 1) return i18n.t('routines:when.tomorrow', { time })
  if (days === -1) return i18n.t('routines:when.yesterday', { time })
  return i18n.t('routines:when.date', { date: dayDate(at, now), time })
}

/** When something began: the time today, else its day and time. */
export function sinceTime(at: number, now = Date.now()): string {
  return dayDelta(at, now) === 0 ? format().clock.format(at) : runDay(at, now)
}

/** Under an empty history: what Run now does, and when the first scheduled run comes. */
export function runsHint(routine: RoutineView, now = Date.now()): string {
  const at = routine.nextRunAt
  if (at === null) return i18n.t('routines:runsHint.now')
  const days = dayDelta(at, now)
  const time = format().clock.format(at)
  if (days === 0) return i18n.t('routines:runsHint.today', { time })
  if (days === 1) return i18n.t('routines:runsHint.tomorrow', { time })
  return i18n.t('routines:runsHint.later', { when: runDay(at, now) })
}

/** Under New routine's empty history: what Run now does once it exists, and its first run. */
export function firstRunHint(schedule: Schedule, now = Date.now(), timeZone?: string): string {
  const first = validateSchedule(schedule, now, timeZone)
    ? undefined
    : nextRuns(schedule, now, { count: 1, ...(timeZone ? { timeZone } : {}) })[0]
  return first
    ? i18n.t('routines:runsHint.newAt', { when: runDay(first.at, now) })
    : i18n.t('routines:runsHint.new')
}

/** How far ahead a time is, to the minute: "in 47 min", "in 17 h 47 min", "in 2 days". */
export function untilTime(at: number, now = Date.now()): string {
  const minutes = Math.max(1, Math.ceil((at - now) / MINUTE))
  if (minutes < HOUR / MINUTE) return i18n.t('routines:away.minutes', { count: minutes })
  if (minutes < DAY / MINUTE) {
    const hours = Math.floor(minutes / 60)
    const rest = minutes % 60
    return rest === 0
      ? i18n.t('routines:away.hours', { hours })
      : i18n.t('routines:away.hoursMinutes', { hours, minutes: rest })
  }
  return i18n.t('routines:away.days', { count: Math.round((minutes * MINUTE) / DAY) })
}

/** How long a run has worked, to the second under an hour: "18s", "1m 18s", "1h 5m". */
export function runningFor(since: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor((now - since) / 1000))
  return shortDuration(seconds * 1000)
}

/** A run's time: when it was due, or when it started for Run now. */
export function runTime(run: RunDigest, now = Date.now()): string | null {
  if (run.trigger === 'manual') return run.startedAt === null ? null : runDay(run.startedAt, now)
  const at = run.scheduledFor ?? run.startedAt
  return at === null ? null : runDay(at, now)
}

/** The lengths an Every schedule offers, in minutes, with a routine's own when it is another. */
export function everyChoices(current: number): number[] {
  const choices = [5, 10, 15, 30, 60, 120, 180, 240, 360, 480, 720]
  return choices.includes(current) ? choices : [...choices, current].sort((a, b) => a - b)
}

/** A length in minutes as a choice names it: "15 minutes", "1 hour", "90 minutes". */
export function minutesLabel(minutes: number): string {
  return minutes >= 60 && minutes % 60 === 0
    ? i18n.t('routines:limit.hours', { count: minutes / 60 })
    : i18n.t('routines:limit.minutes', { count: minutes })
}

/** The cron fields, in the order an expression gives them. */
export const CRON_FIELDS = ['minute', 'hour', 'dayOfMonth', 'month', 'dayOfWeek'] as const

/** Which of a cron expression's fields the caret is in; null in a macro, or past the fifth. */
export function cronFieldAt(text: string, caret: number): number | null {
  const before = text.slice(0, caret).replace(/^\s+/, '')
  if (before.startsWith('@')) return null
  const index = before.split(/\s+/).length - 1
  return index < CRON_FIELDS.length ? index : null
}

/** A history row: a run, and how many skipped runs in a row it stands for. */
export interface RunEntry {
  run: RunView
  skipped: number
}

/** The runs as the history lists them, each stretch of skips for one reason folded into one. */
export function runEntries(runs: readonly RunView[]): RunEntry[] {
  const entries: RunEntry[] = []
  for (const run of runs) {
    const last = entries.at(-1)
    if (
      run.status === 'skipped' &&
      last?.run.status === 'skipped' &&
      last.run.reason === run.reason &&
      (last.run.error?.message ?? null) === (run.error?.message ?? null)
    ) {
      last.skipped++
    } else {
      entries.push({ run, skipped: run.status === 'skipped' ? 1 : 0 })
    }
  }
  return entries
}

/** "Run now", "Catch-up" or "Scheduled", after a run's time. */
export function runTrigger(run: RoutineRun): string {
  if (run.trigger === 'manual') return i18n.t('routines:trigger.manual')
  if (run.trigger === 'catch-up') return i18n.t('routines:trigger.catchUp')
  return i18n.t('routines:trigger.schedule')
}

/** What became of a run, or what it is doing. */
export function runStatus(run: RunDigest): string {
  switch (run.status) {
    case 'starting':
      return i18n.t('routines:run.starting')
    case 'running':
      return i18n.t('routines:run.running')
    case 'waiting':
      return i18n.t('routines:run.waiting')
    case 'queued':
      // A bound run waits for its session's turn to end, not for a free slot.
      return i18n.t(run.targetSessionId ? 'routines:target.queued' : 'routines:run.queued')
    case 'succeeded':
      return i18n.t('routines:run.succeeded')
    case 'failed':
      return run.error?.message || i18n.t('routines:run.failed')
    case 'timed_out':
      return run.error?.message || i18n.t('routines:run.timedOut')
    case 'cancelled':
      return i18n.t('routines:run.cancelled')
    case 'interrupted':
      return i18n.t('routines:run.interrupted')
    case 'skipped':
      if (run.reason === 'plan_limit') return i18n.t('routines:run.skippedLimit')
      if (run.reason === 'overlap') return i18n.t('routines:run.skippedOverlap')
      if (run.error?.message) {
        return i18n.t('routines:run.skippedReason', { reason: run.error.message })
      }
      return i18n.t('routines:run.skippedOverlap')
  }
}

/** Whether a run failed and has no session to open, so its row holds the details itself. */
export function isFailedWithoutSession(run: RunDigest, session: unknown): boolean {
  return !session && FAILED_RUN_STATUSES.includes(run.status)
}

/** Why a run failed, else the first line of its output, else what became of it. */
export function runSummary(run: RunDigest): string {
  // A failed run's partial answer says less than its error.
  if (run.status === 'failed' || run.status === 'timed_out') return runStatus(run)
  const output = run.output ? firstLine(run.output) : ''
  return output || runStatus(run)
}

/** What became of the result of a run whose routine sends it to a chat; null for any other. */
export function runDelivery({ delivery }: Pick<RoutineRun, 'delivery'>): string | null {
  if (!delivery) return null
  const { channelTitle, chatTitle, direct, state, error } = delivery
  const chat = `${channelTitle} · ${direct ? i18n.t('routines:delivery.private') : (chatTitle ?? i18n.t('routines:delivery.group'))}`
  const said = i18n.t(`routines:delivery.${state}`, { chat })
  return error && state !== 'gone' ? `${said} ${error}` : said
}

export function firstLine(text: string): string {
  return markdownFirstLine(text).slice(0, 200)
}

/** How long a run worked, or has waited, as the history's mono column gives it: "4m 12s". */
export function runDuration(run: RunDigest, now = Date.now()): string | null {
  if (run.startedAt === null) return null
  if (run.endedAt !== null) return shortDuration(run.workingMs)
  if (run.status === 'waiting') {
    return i18n.t('routines:run.waitingFor', {
      duration: shortDuration(Math.max(0, now - run.startedAt - run.workingMs)),
    })
  }
  if (run.status === 'starting' || run.status === 'running') {
    return i18n.t('routines:run.working', {
      duration: shortDuration(Math.max(0, now - run.startedAt)),
    })
  }
  return null
}

export type RoutinePause = NonNullable<RoutineView['pause']>

export type RoutineState =
  | { kind: 'waiting'; since: number | null }
  | { kind: 'running'; status: 'starting' | 'running'; since: number | null }
  | { kind: 'queued' }
  | { kind: 'off' }
  | { kind: 'done' }
  | { kind: 'paused'; pause: RoutinePause | null }
  /** A one-time routine that could not run at its time and does so later. */
  | { kind: 'owed'; for: RoutineWaitReason; pause: RoutinePause | null }
  | { kind: 'next'; at: number }
  | { kind: 'on' }

/** What a routine is doing, by the priority its row and page show: its run first. */
export function routineState(routine: RoutineView): RoutineState {
  const active = routine.activeRun
  if (active?.status === 'waiting') {
    // Its working time stops while it waits, so the wait began that long after its start.
    const since = active.startedAt === null ? null : active.startedAt + active.workingMs
    return { kind: 'waiting', since }
  }
  if (active?.status === 'starting' || active?.status === 'running') {
    return { kind: 'running', status: active.status, since: active.startedAt }
  }
  if (active?.status === 'queued') return { kind: 'queued' }
  if (routine.waiting) {
    return { kind: 'owed', for: routine.waiting.for, pause: routine.pause }
  }
  if (routine.state === 'off') return { kind: 'off' }
  if (routine.state === 'done') return { kind: 'done' }
  if (routine.state === 'paused') return { kind: 'paused', pause: routine.pause }
  if (routine.nextRunAt !== null) return { kind: 'next', at: routine.nextRunAt }
  return { kind: 'on' }
}

/** What a row's status metadata shows: active run, pause, last run with optional next run, or next run. */
export type LastRunCell =
  | Extract<RoutineState, { kind: 'waiting' | 'running' | 'queued' | 'paused' }>
  | { kind: 'failed'; at: number | null; run: RoutineRun; nextAt: number | null }
  | { kind: 'succeeded'; at: number | null; nextAt: number | null }
  | {
      kind: 'ended'
      status: 'cancelled' | 'interrupted' | 'skipped'
      at: number | null
      nextAt: number | null
    }
  | { kind: 'next'; at: number }
  | { kind: 'done' }
  | { kind: 'never' }

export function lastRunCell(routine: RoutineView): LastRunCell {
  const state = routineState(routine)
  if (
    state.kind === 'waiting' ||
    state.kind === 'running' ||
    state.kind === 'queued' ||
    state.kind === 'paused'
  ) {
    return state
  }
  const nextAt = state.kind === 'next' ? state.at : null
  const last = routine.lastRun
  const at = last ? (last.endedAt ?? last.startedAt ?? last.scheduledFor) : null
  // Preserve the last run outcome and time even when a next scheduled run exists.
  if (last && FAILED_RUN_STATUSES.includes(last.status)) {
    return { kind: 'failed', at, run: last, nextAt }
  }
  if (last?.status === 'succeeded') return { kind: 'succeeded', at, nextAt }
  if (
    last?.status === 'cancelled' ||
    last?.status === 'interrupted' ||
    last?.status === 'skipped'
  ) {
    return { kind: 'ended', status: last.status, at, nextAt }
  }
  if (state.kind === 'next') return state
  return state.kind === 'done' ? { kind: 'done' } : { kind: 'never' }
}

/** A next run in a row's Status: "Today, 9:00 AM · in 3 h". */
export function nextRunText(at: number, now = Date.now()): string {
  return i18n.t('routines:row.nextAt', { when: runDay(at, now), away: untilTime(at, now) })
}

/** A run ahead in a schedule's preview: "Today · 9:00 AM", "Fri, Nov 6 · 9:00 AM". */
export function previewTime(at: number, now = Date.now()): string {
  const time = format().clock.format(at)
  return dayDelta(at, now) === 0
    ? i18n.t('routines:schedule.previewToday', { time })
    : i18n.t('routines:schedule.previewAt', { date: dayDate(at, now), time })
}

/** Under a routine's name: its prompt's first line, or its project when the name is that line. */
export function rowDescription(routine: RoutineView, project: string): string {
  const line = firstLine(routine.prompt)
  return line && line !== routine.name ? line : project
}

/** A routine's state as a sentence, for its page under the name. */
export function stateText(routine: RoutineView, now = Date.now()): string {
  const state = routineState(routine)
  switch (state.kind) {
    case 'waiting':
      return state.since === null
        ? i18n.t('routines:state.waiting')
        : i18n.t('routines:state.waitingSince', { time: sinceTime(state.since, now) })
    case 'running':
      if (state.status === 'starting') return i18n.t('routines:state.starting')
      return state.since === null
        ? i18n.t('routines:state.running')
        : i18n.t('routines:state.runningSince', { time: sinceTime(state.since, now) })
    case 'queued':
      return i18n.t('routines:state.queued')
    case 'off':
      return i18n.t('routines:state.off')
    case 'done':
      return i18n.t('routines:state.done')
    case 'paused':
      return pausedText(state.pause, now, routineHost(routine.id))
    case 'owed':
      return owedNotice(state, now, routineHost(routine.id))
    case 'next':
      return nextText(state.at, now)
    case 'on':
      return i18n.t('routines:state.on')
  }
}

/** "Next run tomorrow, 9:00 AM", then how soon, as "in 17 h 47 min". */
function nextText(at: number, now: number): string {
  const days = dayDelta(at, now)
  const time = format().clock.format(at)
  const away = untilTime(at, now)
  if (days === 0) return i18n.t('routines:state.nextToday', { time, away })
  if (days === 1) return i18n.t('routines:state.nextTomorrow', { time, away })
  return i18n.t('routines:state.next', { when: runDay(at, now), away })
}

/** "Paused until 2:30 PM: Claude Code's 5-hour limit is 92% used", under a routine's name. */
function pausedText(pause: RoutinePause | null, now: number, hostId: string | null): string {
  if (!pause) return i18n.t('routines:state.paused')
  const reason = pauseReason(pause, hostId)
  if (pause.resetsAt === null) return i18n.t('routines:state.pausedFor', { reason })
  const { day, time } = pauseEnd(pause.resetsAt, now)
  return day === null
    ? i18n.t('routines:state.pausedUntil', { time, reason })
    : i18n.t('routines:state.pausedUntilDay', { day, time, reason })
}

function pauseReason(pause: RoutinePause, hostId: string | null): string {
  const agent = agentName(pause.agentId, hostId)
  const limit = pauseWindow(pause, hostId)
  return pause.usedPercent === null
    ? i18n.t('routines:pause.reached', { agent, limit })
    : i18n.t('routines:pause.used', { agent, limit, percent: Math.round(pause.usedPercent) })
}

/** A pause's notice: the window, its use, and when the routines resume; `hostId` is the routine's. */
export function pauseNotice(
  pause: RoutinePause,
  now = Date.now(),
  hostId: string | null = null,
): string {
  const limit = pauseWindow(pause, hostId)
  const use =
    pause.usedPercent === null
      ? i18n.t('routines:pause.limitReached', { limit })
      : i18n.t('routines:pause.limitUsed', { limit, percent: Math.round(pause.usedPercent) })
  if (pause.resetsAt === null) return use
  const { day, time } = pauseEnd(pause.resetsAt, now)
  const resume =
    day === null
      ? i18n.t('routines:pause.resumes', { time })
      : i18n.t('routines:pause.resumesDay', { day, time })
  return i18n.t('routines:pause.notice', { use, resume })
}

/** What a one-time routine still waits for, and that it then runs once. */
export function owedNotice(
  state: Extract<RoutineState, { kind: 'owed' }>,
  now = Date.now(),
  hostId: string | null = null,
): string {
  const then = i18n.t(`routines:owed.${state.for}.then`)
  if (state.for !== 'plan_limit' || !state.pause) return then
  const limit = pauseWindow(state.pause, hostId)
  const { usedPercent, resetsAt } = state.pause
  const use =
    usedPercent === null
      ? i18n.t('routines:pause.limitReached', { limit })
      : i18n.t('routines:pause.limitUsed', { limit, percent: Math.round(usedPercent) })
  if (resetsAt === null) return i18n.t('routines:owed.notice', { then, use })
  const { day, time } = pauseEnd(resetsAt, now)
  const resume =
    day === null
      ? i18n.t('routines:owed.after', { time })
      : i18n.t('routines:owed.afterDay', { day, time })
  return i18n.t('routines:owed.notice', { then: resume, use })
}

/** The window a pause names, by the label the agent's limits give it. */
function pauseWindow(pause: RoutinePause, hostId: string | null): string {
  const limit = agentsOn(useAgentsStore.getState(), hostId).byId[pause.agentId]?.limits.find(
    (known) => known.window === pause.window,
  )
  return limitPhrase(limit ?? { window: pause.window, label: pause.window })
}

/** When a pause ends: the time, with the weekday or the date when it is not today. */
function pauseEnd(at: number, now: number): { day: string | null; time: string } {
  const days = dayDelta(at, now)
  const time = format().clock.format(at)
  if (days === 0) return { day: null, time }
  const date = days > 0 && days <= 6 ? format().weekday.format(at) : format().monthDay.format(at)
  return { day: date, time }
}

function lastRunTimestamp(routine: RoutineView): number {
  const last = routine.lastRun
  return last ? (last.endedAt ?? last.startedAt ?? last.scheduledFor ?? 0) : 0
}

/** Waiting runs lead, then active runs, then unseen failures and unseen ended runs, then idle rows. */
function urgency(routine: RoutineView): number {
  const status = routine.activeRun?.status
  if (status === 'waiting') return 0
  if (status === 'starting' || status === 'running' || status === 'queued') return 1
  if (routine.unseen.failed > 0) return 2
  if (routine.unseen.ended > 0) return 3
  return 4
}

/** Routines under On: waiting, active, and unseen results first, then by next run, then by name. */
export function onRoutines(routines: RoutineView[]): RoutineView[] {
  return routines
    .filter((routine) => routine.state !== 'off' && routine.state !== 'done')
    .sort((a, b) => {
      const rankDiff = urgency(a) - urgency(b)
      if (rankDiff !== 0) return rankDiff
      if (routineUnseenKind(a) !== null) {
        const recentDiff = lastRunTimestamp(b) - lastRunTimestamp(a)
        if (recentDiff !== 0) return recentDiff
      }
      return (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity) || a.name.localeCompare(b.name)
    })
}

/** Routines under Off: active and unseen results first, then off before done, then by name. */
export function offRoutines(routines: RoutineView[]): RoutineView[] {
  const done = (routine: RoutineView) => (routine.state === 'done' ? 1 : 0)
  return routines
    .filter((routine) => routine.state === 'off' || routine.state === 'done')
    .sort((a, b) => {
      const rankDiff = urgency(a) - urgency(b)
      if (rankDiff !== 0) return rankDiff
      if (routineUnseenKind(a) !== null) {
        const recentDiff = lastRunTimestamp(b) - lastRunTimestamp(a)
        if (recentDiff !== 0) return recentDiff
      }
      return done(a) - done(b) || a.name.localeCompare(b.name)
    })
}

/** What the sidebar row says it shows, in words. */
export function signalText(signal: RoutineSignal): string {
  switch (signal.kind) {
    case 'waiting':
      return i18n.t('routines:signal.waiting', { count: signal.count })
    case 'failed':
      return i18n.t('routines:signal.failed')
    case 'running':
      return i18n.t('routines:signal.running', { count: signal.count })
    case 'unread':
      return i18n.t('routines:signal.unread')
  }
}

/** The values a routine's options stand for, as the agent menu reads them. */
export function optionValues(options: RoutineOption[]): OptionValues {
  return Object.fromEntries(options.map((option) => [option.id, option.value]))
}

/** The model, model config and thought level values a routine saves for its agent. */
export function routineOptions(
  entry: AgentOptions | undefined,
  values: OptionValues,
  agentId?: AgentId,
): RoutineOption[] {
  if (!entry) {
    return Object.entries(values).map(([id, value]) => ({ id, value }))
  }
  const wanted = startValues(entry, values)
  const kept = new Set(['model', 'model_config', 'thought_level'])
  const out = startConfig(entry, values)
    .filter((option) => kept.has(option.category) && wanted[option.id] !== undefined)
    .map((option) => ({ id: option.id, value: wanted[option.id]! }))

  const modelOpt = entry.config.find((o) => o.category === 'model')
  const modelId = modelOpt?.id ?? 'model'
  const rawModel =
    typeof values[modelId] === 'string'
      ? (values[modelId] as string)
      : modelId !== 'model' && typeof values.model === 'string'
        ? (values.model as string)
        : null
  if (rawModel && decodeProviderModelChoice(rawModel)) {
    const upsert = (id: string, value: string | boolean) => {
      const idx = out.findIndex((item) => item.id === id)
      if (idx >= 0) out[idx] = { id, value }
      else out.push({ id, value })
    }
    upsert(modelId, rawModel)
    const effortId = providerEffortOptionId(harnessOf(agentId ?? entry.agentId))
    if (effortId && typeof values[effortId] === 'string') {
      upsert(effortId, values[effortId])
    }
  }
  return out
}

/** The project a routine's runs work in, or null for its own scratch folder. */
export function routineProject(
  routine: Pick<Routine, 'projectPath'>,
  projects: readonly Project[],
): Project | null {
  return routine.projectPath === null
    ? null
    : (projects.find((project) => project.path === routine.projectPath) ?? null)
}

/** Snapshot passed to New routine when duplicating an existing routine. */
export interface RoutineDuplicateDraft {
  sourceId: string
  hostId: string | null
  draft: RoutineDraft
}

/** Deep-copies a schedule so editing a duplicated draft never mutates the source routine. */
export function cloneSchedule(schedule: Schedule): Schedule {
  switch (schedule.kind) {
    case 'once':
      return {
        kind: 'once',
        at: schedule.at,
        ...(schedule.timeZone ? { timeZone: schedule.timeZone } : {}),
      }
    case 'every':
      return { kind: 'every', minutes: schedule.minutes, from: schedule.from }
    case 'weekly':
      return {
        kind: 'weekly',
        days: [...schedule.days],
        time: schedule.time,
        ...(schedule.timeZone ? { timeZone: schedule.timeZone } : {}),
      }
    case 'cron':
      return {
        kind: 'cron',
        expression: schedule.expression,
        ...(schedule.timeZone ? { timeZone: schedule.timeZone } : {}),
      }
  }
}

/** Default name for a duplicated routine with a localized copy suffix, clamped to the max length. */
export function duplicateRoutineName(name: string): string {
  const trimmed = name.trim()
  if (!trimmed) return ''
  const templated = i18n.t('routines:routine.duplicateName', { name: trimmed })
  if (templated.length <= ROUTINE_NAME_CHARS) return templated
  const suffixOnly = i18n.t('routines:routine.duplicateName', { name: '' })
  const budget = Math.max(0, ROUTINE_NAME_CHARS - suffixOnly.length)
  return i18n
    .t('routines:routine.duplicateName', { name: trimmed.slice(0, budget).trimEnd() })
    .slice(0, ROUTINE_NAME_CHARS)
}

/** Builds a full prefilled draft from an existing routine so users can duplicate without refilling. */
export function duplicateRoutineDraft(routine: Routine): RoutineDraft {
  return {
    name: duplicateRoutineName(routine.name),
    prompt: routine.prompt,
    agentId: routine.agentId,
    projectPath: routine.projectPath,
    ...(routine.readRoots && routine.readRoots.length > 0
      ? { readRoots: [...routine.readRoots] }
      : {}),
    ...(routine.botId !== undefined ? { botId: routine.botId } : {}),
    ...(routine.inheritBotAgent ? { inheritBotAgent: true } : {}),
    options: routine.options.map((option) => ({ id: option.id, value: option.value })),
    trigger: { kind: 'schedule', schedule: cloneSchedule(routine.trigger.schedule) },
    scope: { level: routine.scope.level, web: routine.scope.web },
    ...(routine.permissionMode !== undefined ? { permissionMode: routine.permissionMode } : {}),
    ...(routine.allowSubsessions !== undefined
      ? { allowSubsessions: routine.allowSubsessions }
      : {}),
    ...(routine.reportPolicy !== undefined ? { reportPolicy: routine.reportPolicy } : {}),
    timeLimitMinutes: routine.timeLimitMinutes,
    ...keptRunsFields(keptRunsOf(routine)),
  }
}

/** What a run's row reads as: its mark's and its line's color. */
export type RunTone = 'ok' | 'fail' | 'wait' | 'quiet' | 'busy'

export function runTone(status: RunStatus): RunTone {
  switch (status) {
    case 'succeeded':
      return 'ok'
    case 'failed':
    case 'timed_out':
      return 'fail'
    case 'waiting':
      return 'wait'
    case 'cancelled':
    case 'interrupted':
    case 'skipped':
      return 'quiet'
    default:
      return 'busy'
  }
}

// ---------- The list's cards ----------

/** When a run happened: when it was due, or when it started for Run now; null before either. */
export function runAt(run: RunDigest): number | null {
  if (run.trigger === 'manual') return run.startedAt ?? run.endedAt
  return run.scheduledFor ?? run.startedAt ?? run.endedAt
}

/**
 * A card's run strip, oldest first: the runs its host sent, else its last run alone. A queued run
 * is left out, since the strip's last slot shows it.
 */
export function stripRuns(routine: RoutineView): RunDigest[] {
  const runs = routine.recent
    ? [...routine.recent].reverse()
    : routine.lastRun
      ? [runDigest(routine.lastRun)]
      : []
  return runs.filter((run) => run.status !== 'queued')
}

/** The newest run that has ended, for the card's "what it said last". */
export function lastEnded(routine: RoutineView, runs: readonly RunDigest[]): RunDigest | null {
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i]!
    if (run.status !== 'starting' && run.status !== 'running' && run.status !== 'waiting')
      return run
  }
  const last = routine.lastRun
  return last && last.endedAt !== null ? runDigest(last) : null
}

/** A day as the card names it beside a time: "Today", "Tomorrow", "Fri", "Oct 30". */
export function dayWord(at: number, now = Date.now()): string {
  const days = dayDelta(at, now)
  if (days === 0) return i18n.t('routines:card.today')
  if (days === 1) return i18n.t('routines:card.tomorrow')
  if (days === -1) return i18n.t('routines:card.yesterday')
  if (days > 1 && days <= 6) return format().weekday.format(at)
  return format().monthDay.format(at)
}

/** What the strip covers: "Last 24 runs · past 3 days", or the runs before it was turned off. */
export function stripSpan(runs: readonly RunDigest[], on: boolean, now = Date.now()): string {
  // The card's last block already says it has not run.
  if (runs.length === 0) return ''
  if (!on) return i18n.t('routines:card.beforeOff', { count: runs.length })
  const first = runAt(runs[0]!) ?? now
  const hours = Math.max(1, Math.ceil((now - first) / HOUR))
  const span =
    hours < 24
      ? i18n.t('routines:card.spanHours', { count: hours })
      : hours < 24 * 60
        ? i18n.t('routines:card.spanDays', { count: Math.ceil(hours / 24) })
        : i18n.t('routines:card.spanMonths', { count: Math.round(hours / 24 / 30) })
  return i18n.t('routines:card.recent', { count: runs.length, span })
}

/** The strip's verdict in a phrase: a streak of failures, else the counts that matter. */
export interface StripVerdict {
  streak: { count: number; timedOut: boolean } | null
  succeeded: number
  failed: number
  skipped: number
  total: number
}

export function stripVerdict(runs: readonly RunDigest[]): StripVerdict {
  const ended = runs.filter((run) => run.endedAt !== null || run.status === 'skipped')
  let streak = 0
  let timedOut = true
  for (let i = ended.length - 1; i >= 0; i--) {
    const run = ended[i]!
    if (!FAILED_RUN_STATUSES.includes(run.status)) break
    streak++
    if (run.status !== 'timed_out') timedOut = false
  }
  return {
    streak: streak >= 2 ? { count: streak, timedOut } : null,
    succeeded: ended.filter((run) => run.status === 'succeeded').length,
    failed: ended.filter((run) => FAILED_RUN_STATUSES.includes(run.status)).length,
    skipped: ended.filter((run) => run.status === 'skipped').length,
    total: ended.length,
  }
}

/** How far along the wait for the next run is, 0 to 1, from the newest run (or the last change). */
export function nextProgress(
  routine: RoutineView,
  runs: readonly RunDigest[],
  next: number,
  now = Date.now(),
): number {
  const newest = runs.length > 0 ? runAt(runs[runs.length - 1]!) : null
  const from = newest !== null && newest < now ? newest : routine.updatedAt
  if (next <= from) return 1
  return Math.min(1, Math.max(0.02, (now - from) / (next - from)))
}

/** A run's status in a word, for the strip's popover and the card's last result. */
export function runWord(run: RunDigest): string {
  switch (run.status) {
    case 'succeeded':
      return i18n.t('routines:card.status.succeeded')
    case 'failed':
      return i18n.t('routines:card.status.failed')
    case 'timed_out':
      return i18n.t('routines:card.status.timedOut')
    case 'skipped':
      return i18n.t('routines:card.status.skipped')
    case 'cancelled':
      return i18n.t('routines:card.status.cancelled')
    case 'interrupted':
      return i18n.t('routines:card.status.interrupted')
    case 'waiting':
      return i18n.t('routines:card.status.waiting')
    case 'queued':
      return i18n.t('routines:card.status.queued')
    case 'starting':
    case 'running':
      return i18n.t('routines:card.status.running')
  }
}

/** What a run said, for the popover and the card: why it failed or skipped, else its answer's first line. */
export function runLine(run: RunDigest): string {
  if (run.status === 'succeeded') {
    const line = run.output ? firstLine(run.output) : ''
    return line || i18n.t('routines:run.noOutput')
  }
  if (run.status === 'skipped' || FAILED_RUN_STATUSES.includes(run.status)) return runStatus(run)
  if (run.output) return firstLine(run.output)
  return ''
}
