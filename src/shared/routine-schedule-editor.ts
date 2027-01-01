// Pure state machine for the routine schedule editor: keeps validation, preview, and emitted
// schedules on a single clock instant, syncs idle editors with remote updates without clobbering
// local edits, preserves explicit time zones across Every switches, and decouples Weekly/Daily
// UI mode from the 7-day storage shape.

import { parseClockInput } from './clock-input'
import type { Schedule } from './routines'
import {
  MINUTE,
  nextHourOnceAt,
  resolveOnceAt,
  localDateString,
  scheduleTimeZone,
  systemTimeZone,
  validateSchedule,
  type ScheduleProblem,
} from './schedule'

export type ScheduleSegment = 'once' | 'every' | 'daily' | 'weekly' | 'cron'

export const SCHEDULE_SEGMENTS: readonly ScheduleSegment[] = [
  'once',
  'every',
  'daily',
  'weekly',
  'cron',
]

export const EVERY_DAY: readonly number[] = [0, 1, 2, 3, 4, 5, 6]
export const DEFAULT_WEEKLY_DAYS: readonly number[] = [1, 2, 3, 4, 5]
export const DEFAULT_SCHEDULE_TIME = '09:00'
export const DEFAULT_EVERY_MINUTES = 60
export const DEFAULT_CRON_EXPRESSION = '0 9 * * 1-5'

const MAX_PENDING_EMITS = 16
const CLOCK_RE = /^([01]\d|2[0-3]):[0-5]\d$/

export interface ScheduleEditorState {
  draft: Schedule
  /** UI segment kept separate from storage so 7 selected weekdays can stay editable in Weekly. */
  segment: ScheduleSegment
  /** Most recent schedule prop observed from the parent/host. */
  lastSynced: Schedule
  /** Exact reference of the last `schedule` prop passed to `syncExternalSchedule`. */
  lastSyncedRef: Schedule
  /** Most recent explicit IANA time zone on a civil schedule, preserved across Every switches. */
  civilTimeZone: string | undefined
  minutes: number
  from: number | null
  /** Raw clock text while typing into or showing an invalid value in the clock input. */
  clockText: string | null
  /** True after validating a blurred or submitted clock text that failed `parseClockInput`. */
  clockInvalid: boolean
  /** The counted-from instant when typing into its input began; only read while editing Every. */
  fromBeforeTyping: number | null
  date: string
  time: string
  days: number[]
  expression: string
  /** True while local edits differ from `lastSynced` or await host confirmation. */
  hasLocalDraftEdit: boolean
  /** Valid schedules emitted to an existing routine's host that have not echoed back yet. */
  pendingEmits: Schedule[]
  /** Remote schedule received while locally dirty and not matching local edits. */
  remoteConflict: Schedule | null
  /** Last reading observed from the shared periodic clock. */
  clockNow: number
  /** Newer wall-clock instant captured on mount, edit, or submit revalidation. */
  overrideNow: number | null
  /** Whether Once's date and time were picked or loaded, rather than suggested for a new routine. */
  onceManual?: boolean
  /** Daily's and Weekly's clock while Once shows its own. */
  periodicTime?: string
  /** Once's date and time, 'YYYY-MM-DDTHH:mm', while another kind shows. */
  onceAt?: string
  /** Whether Once's date and time are the ones suggested, which a later suggestion may move on. */
  onceSuggested?: boolean
}

export interface ScheduleEditorInit {
  schedule: Schedule
  /** Saved routine schedule when editing an existing routine; null when creating a new routine. */
  saved: Schedule | null
  /** Host fallback IANA time zone for legacy existing schedules without an explicit timeZone. */
  hostTimeZone?: string
  /** Shared clock reading (e.g. `useNow()`). */
  clockNow: number
  /** Current wall-clock instant (defaults to `clockNow`). */
  liveNow?: number
  /** Client system IANA time zone (defaults to `systemTimeZone()`). */
  systemZone?: string
}

export interface ScheduleEditorContext {
  saved: Schedule | null
  hostTimeZone?: string
  /** Wall-clock instant for interactive edits (defaults to `Date.now()`). */
  liveNow?: number
  /** Client system IANA time zone (defaults to `systemTimeZone()`). */
  systemZone?: string
}

export interface ScheduleEditorTransition {
  state: ScheduleEditorState
  /** Validation result of `state.draft` at the transition's effective instant. */
  problem: ScheduleProblem | null
  /**
   * Schedule to pass to `onSchedule`, or null when nothing should be emitted:
   * - New routines (`saved === null`): always emits the current draft so parent state never keeps
   *   a stale prior valid schedule when the current draft is invalid.
   * - Existing routines (`saved !== null`): emits only when valid and either changed from
   *   `lastSynced` or superseding an in-flight emit.
   */
  emitSchedule: Schedule | null
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function sortedDays(days: readonly number[]): number[] {
  return [...days].sort((a, b) => a - b)
}

function sameDays(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false
  const left = sortedDays(a)
  const right = sortedDays(b)
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false
  }
  return true
}

/** Structural equality for two schedules, ignoring property insertion and weekday array order. */
export function schedulesEqual(a: Schedule | null, b: Schedule | null): boolean {
  if (a === b) return true
  if (a === null || b === null || a.kind !== b.kind) return false
  switch (a.kind) {
    case 'once':
      return b.kind === 'once' && a.at === b.at && a.timeZone === b.timeZone
    case 'every':
      return b.kind === 'every' && a.minutes === b.minutes && a.from === b.from
    case 'weekly':
      return (
        b.kind === 'weekly' &&
        a.time === b.time &&
        a.timeZone === b.timeZone &&
        sameDays(a.days, b.days)
      )
    case 'cron':
      return b.kind === 'cron' && a.expression === b.expression && a.timeZone === b.timeZone
  }
}

export function segmentOfSchedule(schedule: Schedule): ScheduleSegment {
  if (schedule.kind === 'weekly') return schedule.days.length === 7 ? 'daily' : 'weekly'
  return schedule.kind
}

export function isClockText(text: string): boolean {
  return CLOCK_RE.test(text)
}

export function localDateOfInstant(at: number): string {
  const date = new Date(at)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

export function localClockOfInstant(at: number): string {
  const date = new Date(at)
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

/** A local 'YYYY-MM-DD', and 'HH:mm' when given, as an epoch ms instant. */
export function localDateTimeInstant(date: string, time = '00:00'): number {
  const [year, month, day] = date.split('-').map(Number)
  const [hour, minute] = time.split(':').map(Number)
  return new Date(year!, month! - 1, day, hour, minute).getTime()
}

/** The next whole hour after `now`, which a new Every schedule is counted from. */
export function nextWholeHour(now: number): number {
  const date = new Date(now)
  date.setMinutes(60, 0, 0)
  return date.getTime()
}

/** Local 'HH:mm' on `now`'s local calendar day, which an Every schedule is counted from. */
export function todayClockInstant(time: string, now: number): number {
  return localDateTimeInstant(localDateOfInstant(now), time)
}

function timeOfSchedule(schedule: Schedule): string {
  if (schedule.kind === 'once') return schedule.at.slice(11, 16)
  if (schedule.kind === 'weekly') return schedule.time
  return DEFAULT_SCHEDULE_TIME
}

function cloneScheduleValue(schedule: Schedule): Schedule {
  switch (schedule.kind) {
    case 'once':
      return {
        kind: 'once',
        at: schedule.at,
        ...(schedule.timeZone !== undefined ? { timeZone: schedule.timeZone } : {}),
      }
    case 'every':
      return { kind: 'every', minutes: schedule.minutes, from: schedule.from }
    case 'weekly':
      return {
        kind: 'weekly',
        days: [...schedule.days],
        time: schedule.time,
        ...(schedule.timeZone !== undefined ? { timeZone: schedule.timeZone } : {}),
      }
    case 'cron':
      return {
        kind: 'cron',
        expression: schedule.expression,
        ...(schedule.timeZone !== undefined ? { timeZone: schedule.timeZone } : {}),
      }
  }
}

function fallbackTimeZoneOf(saved: Schedule | null, hostTimeZone?: string): string | undefined {
  return saved !== null ? hostTimeZone : undefined
}

/** The effective instant used for validation, calendar today, and next-runs preview. */
export function editorNow(state: Pick<ScheduleEditorState, 'clockNow' | 'overrideNow'>): number {
  return state.overrideNow !== null ? Math.max(state.clockNow, state.overrideNow) : state.clockNow
}

/** The effective IANA time zone used to evaluate `state.draft`. */
export function editorEffectiveTimeZone(
  state: Pick<ScheduleEditorState, 'draft'>,
  saved: Schedule | null,
  hostTimeZone?: string,
  systemZone = systemTimeZone(),
): string {
  const fallback = fallbackTimeZoneOf(saved, hostTimeZone)
  return scheduleTimeZone(state.draft, fallback ?? systemZone)
}

/**
 * The IANA time zone stamped onto civil-time edits, preferring `draft.timeZone`, then the last
 * remembered `civilTimeZone` across Every switches, then the host fallback or client system zone.
 */
export function editorEditTimeZone(
  state: Pick<ScheduleEditorState, 'draft' | 'civilTimeZone'>,
  saved: Schedule | null,
  hostTimeZone?: string,
  systemZone = systemTimeZone(),
): string {
  const fallback = fallbackTimeZoneOf(saved, hostTimeZone)
  return (
    (state.draft.kind !== 'every' ? state.draft.timeZone : undefined) ??
    state.civilTimeZone ??
    fallback ??
    systemZone
  )
}

/** Whether the editor has local edits that must not be overwritten by incoming remote updates. */
export function isScheduleEditorDirty(state: ScheduleEditorState): boolean {
  return state.hasLocalDraftEdit || state.clockText !== null || state.clockInvalid
}

/** The clock string shown in the time input: live typed/invalid text, else the committed clock. */
export function displayedScheduleClock(state: ScheduleEditorState, now: number): string {
  return state.clockText ?? committedScheduleClock(state, now)
}

/** The last valid committed 'HH:mm' for the active segment (used by the time picker). */
export function committedScheduleClock(state: ScheduleEditorState, now: number): string {
  return state.segment === 'every'
    ? localClockOfInstant(state.from ?? nextWholeHour(now))
    : state.time
}

/** Validates `state.draft` at `editorNow(state)` in its effective time zone. */
export function validateScheduleEditor(
  state: ScheduleEditorState,
  saved: Schedule | null,
  hostTimeZone?: string,
  systemZone = systemTimeZone(),
): ScheduleProblem | null {
  if (state.clockInvalid) {
    return { reason: 'format', field: 'time', detail: 'use HH:mm' }
  }
  return validateSchedule(
    state.draft,
    editorNow(state),
    editorEffectiveTimeZone(state, saved, hostTimeZone, systemZone),
  )
}

function resolveActionNow(state: ScheduleEditorState, liveNow = Date.now()): number {
  return Math.max(editorNow(state), liveNow)
}

/** Creates initial schedule editor state from `schedule` and the current clock reading. */
export function createScheduleEditorState(init: ScheduleEditorInit): ScheduleEditorState {
  const { schedule, saved, hostTimeZone, clockNow, liveNow, systemZone = systemTimeZone() } = init
  const overrideNow = liveNow !== undefined && liveNow > clockNow ? liveNow : null
  const effectiveNow = overrideNow ?? clockNow
  const fallback = fallbackTimeZoneOf(saved, hostTimeZone)
  const initialZone = scheduleTimeZone(schedule, fallback ?? systemZone)
  const copied = cloneScheduleValue(schedule)
  return {
    draft: copied,
    segment: segmentOfSchedule(copied),
    lastSynced: copied,
    lastSyncedRef: schedule,
    civilTimeZone: copied.kind !== 'every' ? copied.timeZone : undefined,
    minutes: copied.kind === 'every' ? copied.minutes : DEFAULT_EVERY_MINUTES,
    from: copied.kind === 'every' ? copied.from : null,
    clockText: null,
    clockInvalid: false,
    fromBeforeTyping: null,
    date:
      copied.kind === 'once' ? copied.at.slice(0, 10) : localDateString(effectiveNow, initialZone),
    time: timeOfSchedule(copied),
    days:
      copied.kind === 'weekly' && copied.days.length < 7
        ? sortedDays(copied.days)
        : [...DEFAULT_WEEKLY_DAYS],
    expression: copied.kind === 'cron' ? copied.expression : DEFAULT_CRON_EXPRESSION,
    hasLocalDraftEdit: false,
    pendingEmits: [],
    remoteConflict: null,
    clockNow,
    overrideNow,
    onceManual: copied.kind === 'once',
  }
}

/** Advances the editor's clock when the shared periodic clock (`useNow()`) ticks. */
export function syncScheduleEditorClock(
  state: ScheduleEditorState,
  nextClockNow: number,
): ScheduleEditorState {
  if (nextClockNow === state.clockNow) return state
  return {
    ...state,
    clockNow: nextClockNow,
    overrideNow: null,
  }
}

/** Forces the editor to evaluate against `liveNow` (e.g. after submit-time validation fails). */
export function revalidateScheduleEditor(
  state: ScheduleEditorState,
  liveNow: number,
): ScheduleEditorState {
  const nextNow = Math.max(state.clockNow, liveNow)
  if (nextNow === editorNow(state)) return state
  return {
    ...state,
    overrideNow: nextNow,
  }
}

function applySyncedSchedule(
  state: ScheduleEditorState,
  incoming: Schedule,
  incomingRef: Schedule,
  saved: Schedule | null,
  hostTimeZone?: string,
  systemZone = systemTimeZone(),
): ScheduleEditorState {
  const copied = cloneScheduleValue(incoming)
  const fallback = fallbackTimeZoneOf(saved, hostTimeZone)
  const incomingZone = scheduleTimeZone(copied, fallback ?? systemZone)
  const nextDays =
    copied.kind === 'weekly'
      ? copied.days.length < 7
        ? sortedDays(copied.days)
        : state.days.length < 7
          ? state.days
          : [...DEFAULT_WEEKLY_DAYS]
      : state.days
  return {
    ...state,
    draft: copied,
    segment: segmentOfSchedule(copied),
    lastSynced: copied,
    lastSyncedRef: incomingRef,
    civilTimeZone: copied.kind !== 'every' ? copied.timeZone : undefined,
    minutes: copied.kind === 'every' ? copied.minutes : state.minutes,
    from: copied.kind === 'every' ? copied.from : state.from,
    clockText: null,
    clockInvalid: false,
    fromBeforeTyping: null,
    date:
      copied.kind === 'once'
        ? copied.at.slice(0, 10)
        : localDateString(editorNow(state), incomingZone),
    time: copied.kind === 'once' || copied.kind === 'weekly' ? timeOfSchedule(copied) : state.time,
    days: nextDays,
    expression: copied.kind === 'cron' ? copied.expression : state.expression,
    hasLocalDraftEdit: false,
    pendingEmits: [],
    remoteConflict: null,
    onceManual: state.onceManual === true || copied.kind === 'once',
    ...(copied.kind === 'weekly' ? { periodicTime: undefined } : {}),
  }
}

/**
 * Reconciles an incoming `schedule` prop from the parent/host with local editor state:
 * - Same schedule as `draft`: confirms our local edit while preserving UI mode and caches.
 * - Matches an earlier in-flight emit: drops that pending entry without overwriting newer edits.
 * - Editor is idle: adopts the remote schedule into every field so follow-up edits preserve it.
 * - Editor is dirty and incoming differs: preserves local input and records `remoteConflict`.
 */
export function syncExternalSchedule(
  state: ScheduleEditorState,
  incoming: Schedule,
  context: Pick<ScheduleEditorContext, 'saved' | 'hostTimeZone' | 'systemZone'>,
): ScheduleEditorState {
  if (incoming === state.lastSyncedRef) return state
  const sameAsLastSynced = schedulesEqual(incoming, state.lastSynced)
  if (sameAsLastSynced) {
    const needsClear =
      state.hasLocalDraftEdit || state.pendingEmits.length > 0 || state.remoteConflict !== null
    if (!needsClear || !schedulesEqual(incoming, state.draft)) {
      return state
    }
    const copied = cloneScheduleValue(incoming)
    return {
      ...state,
      draft: copied,
      lastSynced: copied,
      lastSyncedRef: incoming,
      civilTimeZone: copied.kind !== 'every' ? copied.timeZone : state.civilTimeZone,
      hasLocalDraftEdit: false,
      pendingEmits: [],
      remoteConflict: null,
    }
  }

  const copied = cloneScheduleValue(incoming)

  // Host (or parent form) echoed back the exact draft currently shown in the editor.
  if (schedulesEqual(copied, state.draft)) {
    const nextCivilTimeZone = copied.kind !== 'every' ? copied.timeZone : state.civilTimeZone
    return {
      ...state,
      draft: copied,
      lastSynced: copied,
      lastSyncedRef: incoming,
      civilTimeZone: nextCivilTimeZone,
      hasLocalDraftEdit: false,
      pendingEmits: [],
      remoteConflict: null,
    }
  }

  // Late response from an earlier in-flight local edit: consume it without clobbering newer edits.
  const pendingIndex = state.pendingEmits.findIndex((pending) => schedulesEqual(pending, copied))
  if (pendingIndex >= 0) {
    return {
      ...state,
      lastSynced: copied,
      lastSyncedRef: incoming,
      pendingEmits: state.pendingEmits.slice(pendingIndex + 1),
    }
  }

  // Idle editor: follow the remote update across every field.
  if (!isScheduleEditorDirty(state)) {
    return applySyncedSchedule(
      state,
      copied,
      incoming,
      context.saved,
      context.hostTimeZone,
      context.systemZone,
    )
  }

  // Locally dirty editor received a conflicting remote update: keep user input and flag conflict.
  return {
    ...state,
    lastSynced: copied,
    lastSyncedRef: incoming,
    remoteConflict: copied,
  }
}

/** Discards local edits/conflict and adopts the latest synced remote schedule. */
export function acceptRemoteSchedule(
  state: ScheduleEditorState,
  context: Pick<ScheduleEditorContext, 'saved' | 'hostTimeZone' | 'systemZone'>,
): ScheduleEditorState {
  return applySyncedSchedule(
    state,
    state.lastSynced,
    state.lastSyncedRef,
    context.saved,
    context.hostTimeZone,
    context.systemZone,
  )
}

function commitDraft(
  state: ScheduleEditorState,
  nextDraft: Schedule,
  patch: Partial<ScheduleEditorState>,
  context: ScheduleEditorContext,
): ScheduleEditorTransition {
  const { saved, hostTimeZone, liveNow, systemZone = systemTimeZone() } = context
  const actionNow = resolveActionNow(state, liveNow)
  const fallback = fallbackTimeZoneOf(saved, hostTimeZone)
  const effectiveZone = scheduleTimeZone(nextDraft, fallback ?? systemZone)
  const clockInvalid = patch.clockInvalid ?? state.clockInvalid
  const problem = clockInvalid
    ? ({ reason: 'format', field: 'time', detail: 'use HH:mm' } satisfies ScheduleProblem)
    : validateSchedule(nextDraft, actionNow, effectiveZone)
  const nextCivilTimeZone =
    nextDraft.kind !== 'every' && nextDraft.timeZone !== undefined
      ? nextDraft.timeZone
      : state.civilTimeZone

  const isNew = saved === null
  const matchesSynced = schedulesEqual(nextDraft, state.lastSynced)
  const shouldEmit =
    isNew || (problem === null && (!matchesSynced || state.pendingEmits.length > 0))
  const emitSchedule = shouldEmit ? cloneScheduleValue(nextDraft) : null

  const pendingEmits =
    !isNew && emitSchedule !== null
      ? [...state.pendingEmits, emitSchedule].slice(-MAX_PENDING_EMITS)
      : state.pendingEmits
  const hasLocalDraftEdit = isNew
    ? false
    : problem !== null || !matchesSynced || pendingEmits.length > 0

  const nextState: ScheduleEditorState = {
    ...state,
    ...patch,
    draft: nextDraft,
    civilTimeZone: nextCivilTimeZone,
    hasLocalDraftEdit,
    pendingEmits,
    remoteConflict: !hasLocalDraftEdit || emitSchedule !== null ? null : state.remoteConflict,
    overrideNow: actionNow > state.clockNow ? actionNow : state.overrideNow,
  }
  return { state: nextState, problem, emitSchedule }
}

/** Puts away the clock of the kind being left, and takes out the one of the kind shown next. */
function keepOwnClocks(state: ScheduleEditorState, segment: ScheduleSegment): ScheduleEditorState {
  const leavesOnce = state.segment === 'once' && segment !== 'once'
  if (leavesOnce) {
    const time = state.periodicTime ?? state.time
    return { ...state, onceAt: `${state.date}T${state.time}`, time, periodicTime: undefined }
  }
  if (segment !== 'once' || state.segment === 'once') return state
  const at = state.onceAt
  const once = at ? { date: at.slice(0, 10), time: at.slice(11, 16) } : {}
  return { ...state, periodicTime: state.time, ...once }
}

/**
 * A new routine's suggested Once time, moved on to the next whole hour once less than a minute of
 * it is left, so it never turns into a past time while the owner fills in the rest. Null when there
 * is nothing to move: another kind shows, the owner picked the time, or the routine is saved.
 */
export function refreshSuggestedOnce(
  state: ScheduleEditorState,
  context: ScheduleEditorContext,
): ScheduleEditorTransition | null {
  if (state.segment !== 'once' || context.saved !== null || state.onceManual) return null
  if (!state.onceSuggested || state.draft.kind !== 'once') return null
  if (state.clockText !== null || state.clockInvalid) return null
  const actionNow = resolveActionNow(state, context.liveNow)
  const zone = editorEditTimeZone(state, null, context.hostTimeZone, context.systemZone)
  const runs = resolveOnceAt(state.draft, zone)
  if (runs !== null && runs >= actionNow + MINUTE) return null
  const at = nextHourOnceAt(actionNow, zone)
  const nextDraft: Schedule = { kind: 'once', at, timeZone: zone }
  const patch = { date: at.slice(0, 10), time: at.slice(11, 16) }
  return commitDraft(state, nextDraft, patch, { ...context, liveNow: actionNow })
}

/**
 * Switches the active schedule segment while preserving civil time zones and weekday caches. With
 * `suggest`, as the form's own switch does, Once keeps its date and time apart from Daily's and
 * Weekly's clock, and in a new routine whose Once time the owner has not picked, Once shows the
 * next whole hour at least a few minutes ahead.
 */
export function chooseScheduleSegment(
  state: ScheduleEditorState,
  segment: ScheduleSegment,
  context: ScheduleEditorContext,
  suggest = false,
): ScheduleEditorTransition {
  const actionNow = resolveActionNow(state, context.liveNow)
  const resolved = { ...context, liveNow: actionNow }
  const editZone = editorEditTimeZone(
    state,
    context.saved,
    context.hostTimeZone,
    context.systemZone,
  )
  const clearClock = { clockText: null, clockInvalid: false, fromBeforeTyping: null } as const
  if (suggest) state = keepOwnClocks(state, segment)
  if (segment === 'once') {
    let at = `${state.date}T${state.time}`
    if (suggest && context.saved === null && !state.onceManual) {
      // Each time Once shows in a new routine, the time it suggested still has a minute ahead.
      const runs = resolveOnceAt({ kind: 'once', at, timeZone: editZone })
      if (!state.onceSuggested || runs === null || runs < actionNow + MINUTE) {
        at = nextHourOnceAt(actionNow, editZone)
      }
    }
    const nextDraft: Schedule = { kind: 'once', at, timeZone: editZone }
    const patch = {
      segment: 'once',
      date: at.slice(0, 10),
      time: at.slice(11, 16),
      onceSuggested: suggest && context.saved === null && !state.onceManual,
      ...clearClock,
    } as const
    return commitDraft(state, nextDraft, patch, resolved)
  }
  if (segment === 'every') {
    const start = state.from ?? nextWholeHour(actionNow)
    const nextDraft: Schedule = { kind: 'every', minutes: state.minutes, from: start }
    return commitDraft(state, nextDraft, { segment: 'every', from: start, ...clearClock }, resolved)
  }
  if (segment === 'daily') {
    const nextDraft: Schedule = {
      kind: 'weekly',
      days: [...EVERY_DAY],
      time: state.time,
      timeZone: editZone,
    }
    return commitDraft(state, nextDraft, { segment: 'daily', ...clearClock }, resolved)
  }
  if (segment === 'weekly') {
    const nextDraft: Schedule = {
      kind: 'weekly',
      days: [...state.days],
      time: state.time,
      timeZone: editZone,
    }
    return commitDraft(state, nextDraft, { segment: 'weekly', ...clearClock }, resolved)
  }
  const nextDraft: Schedule = {
    kind: 'cron',
    expression: state.expression,
    timeZone: editZone,
  }
  return commitDraft(state, nextDraft, { segment: 'cron', ...clearClock }, resolved)
}

/** Updates the calendar date ('YYYY-MM-DD') of a one-time schedule. */
export function setScheduleDate(
  state: ScheduleEditorState,
  nextDate: string,
  context: ScheduleEditorContext,
): ScheduleEditorTransition {
  const editZone = editorEditTimeZone(
    state,
    context.saved,
    context.hostTimeZone,
    context.systemZone,
  )
  const nextDraft: Schedule = {
    kind: 'once',
    at: `${nextDate}T${state.time}`,
    timeZone: editZone,
  }
  const patch = { segment: 'once', date: nextDate, onceManual: true } as const
  return commitDraft(state, nextDraft, patch, context)
}

/** Updates the clock time ('HH:mm') for Once, Daily, or Weekly schedules. */
export function setScheduleTime(
  state: ScheduleEditorState,
  nextTime: string,
  context: ScheduleEditorContext,
): ScheduleEditorTransition {
  const editZone = editorEditTimeZone(
    state,
    context.saved,
    context.hostTimeZone,
    context.systemZone,
  )
  const clearClock = { clockText: null, clockInvalid: false, fromBeforeTyping: null } as const
  if (state.segment === 'once') {
    const nextDraft: Schedule = {
      kind: 'once',
      at: `${state.date}T${nextTime}`,
      timeZone: editZone,
    }
    return commitDraft(
      state,
      nextDraft,
      { time: nextTime, onceManual: true, ...clearClock },
      context,
    )
  }
  const days = state.segment === 'daily' ? [...EVERY_DAY] : [...state.days]
  const nextDraft: Schedule = {
    kind: 'weekly',
    days,
    time: nextTime,
    timeZone: editZone,
  }
  return commitDraft(state, nextDraft, { time: nextTime, ...clearClock }, context)
}

/**
 * Toggles one weekday (0 = Sunday .. 6 = Saturday) in Weekly mode.
 * Keeps at least one day selected and keeps `segment === 'weekly'` even when all 7 days are on.
 */
export function toggleScheduleWeekday(
  state: ScheduleEditorState,
  day: number,
  context: ScheduleEditorContext,
): ScheduleEditorTransition | null {
  const next = state.days.includes(day)
    ? state.days.filter((other) => other !== day)
    : [...state.days, day]
  // At least one day stays on, so the schedule always runs.
  if (next.length === 0) return null
  const picked = sortedDays(next)
  const editZone = editorEditTimeZone(
    state,
    context.saved,
    context.hostTimeZone,
    context.systemZone,
  )
  const nextDraft: Schedule = {
    kind: 'weekly',
    days: picked,
    time: state.time,
    timeZone: editZone,
  }
  return commitDraft(state, nextDraft, { segment: 'weekly', days: picked }, context)
}

/** Updates the interval length in minutes for an Every schedule. */
export function setScheduleEveryMinutes(
  state: ScheduleEditorState,
  minutes: number,
  context: ScheduleEditorContext,
): ScheduleEditorTransition {
  const actionNow = resolveActionNow(state, context.liveNow)
  const start = state.from ?? nextWholeHour(actionNow)
  const nextDraft: Schedule = { kind: 'every', minutes, from: start }
  return commitDraft(
    state,
    nextDraft,
    { segment: 'every', minutes, from: start },
    { ...context, liveNow: actionNow },
  )
}

/**
 * Updates the raw clock text while the user types, without saving or mutating the committed
 * schedule until blur or Enter. If a prior invalid error was showing and the text is now valid,
 * clears the error flag immediately.
 */
export function editScheduleClockText(
  state: ScheduleEditorState,
  text: string,
  context: ScheduleEditorContext,
): ScheduleEditorTransition {
  const actionNow = resolveActionNow(state, context.liveNow)
  const fromBeforeTyping =
    state.segment === 'every'
      ? state.clockText === null
        ? state.from
        : state.fromBeforeTyping
      : null
  const clockInvalid = state.clockInvalid && parseClockInput(text) === null
  const nextState: ScheduleEditorState = {
    ...state,
    clockText: text,
    clockInvalid,
    fromBeforeTyping,
    overrideNow: actionNow > state.clockNow ? actionNow : state.overrideNow,
  }
  return {
    state: nextState,
    problem: validateScheduleEditor(
      nextState,
      context.saved,
      context.hostTimeZone,
      context.systemZone,
    ),
    emitSchedule: null,
  }
}

/**
 * Validates and normalizes `text` on blur, Enter, or time-picker selection across Once, Every,
 * Daily, and Weekly. Invalid text stays intact with an error and is never saved; valid text
 * normalizes to `'HH:mm'` and commits.
 */
export function commitScheduleClockText(
  state: ScheduleEditorState,
  text: string,
  context: ScheduleEditorContext,
): ScheduleEditorTransition {
  const actionNow = resolveActionNow(state, context.liveNow)
  const resolved = { ...context, liveNow: actionNow }
  const normalized = parseClockInput(text)
  if (normalized === null) {
    const fromBeforeTyping =
      state.segment === 'every'
        ? state.clockText === null
          ? state.from
          : state.fromBeforeTyping
        : null
    const nextState: ScheduleEditorState = {
      ...state,
      clockText: text,
      clockInvalid: true,
      fromBeforeTyping,
      overrideNow: actionNow > state.clockNow ? actionNow : state.overrideNow,
    }
    return {
      state: nextState,
      problem: validateScheduleEditor(
        nextState,
        context.saved,
        context.hostTimeZone,
        context.systemZone,
      ),
      emitSchedule: null,
    }
  }

  if (state.segment === 'every') {
    // Another day's start shifts the runs of an interval that does not divide a day, so retyping
    // the same time keeps the original start instant.
    const before = state.clockText === null ? state.from : state.fromBeforeTyping
    const start =
      before !== null && localClockOfInstant(before) === normalized
        ? before
        : state.from !== null && localClockOfInstant(state.from) === normalized
          ? state.from
          : todayClockInstant(normalized, actionNow)
    const nextDraft: Schedule = { kind: 'every', minutes: state.minutes, from: start }
    return commitDraft(
      state,
      nextDraft,
      {
        segment: 'every',
        from: start,
        clockText: null,
        clockInvalid: false,
        fromBeforeTyping: null,
      },
      resolved,
    )
  }

  return setScheduleTime(state, normalized, resolved)
}

/**
 * Cancels in-progress or invalid clock input (e.g. Escape), restoring the committed clock.
 * When another field changed while the clock was invalid and the schedule is now valid, emits the
 * pending schedule so the saved value stays aligned with the preview without double-saving
 * unchanged or already-emitted schedules.
 */
export function cancelScheduleClockText(
  state: ScheduleEditorState,
  context: ScheduleEditorContext,
): ScheduleEditorTransition {
  if (state.clockText === null && !state.clockInvalid) {
    return {
      state,
      problem: validateScheduleEditor(
        state,
        context.saved,
        context.hostTimeZone,
        context.systemZone,
      ),
      emitSchedule: null,
    }
  }
  const cleared: ScheduleEditorState = {
    ...state,
    clockText: null,
    clockInvalid: false,
    fromBeforeTyping: null,
  }
  if (!cleared.hasLocalDraftEdit && cleared.remoteConflict !== null) {
    const adopted = applySyncedSchedule(
      cleared,
      cleared.lastSynced,
      cleared.lastSyncedRef,
      context.saved,
      context.hostTimeZone,
      context.systemZone,
    )
    return {
      state: adopted,
      problem: validateScheduleEditor(
        adopted,
        context.saved,
        context.hostTimeZone,
        context.systemZone,
      ),
      emitSchedule: null,
    }
  }
  const lastSent =
    cleared.pendingEmits.length > 0
      ? cleared.pendingEmits[cleared.pendingEmits.length - 1]!
      : cleared.lastSynced
  if (schedulesEqual(cleared.draft, lastSent)) {
    const actionNow = resolveActionNow(cleared, context.liveNow)
    const nextState: ScheduleEditorState = {
      ...cleared,
      overrideNow: actionNow > cleared.clockNow ? actionNow : cleared.overrideNow,
    }
    const problem = validateScheduleEditor(
      nextState,
      context.saved,
      context.hostTimeZone,
      context.systemZone,
    )
    const isNew = context.saved === null
    return {
      state: {
        ...nextState,
        hasLocalDraftEdit: isNew
          ? false
          : problem !== null ||
            !schedulesEqual(nextState.draft, nextState.lastSynced) ||
            nextState.pendingEmits.length > 0,
      },
      problem,
      emitSchedule: null,
    }
  }
  return commitDraft(cleared, cleared.draft, {}, context)
}

/** Updates the Cron expression draft. */
export function setScheduleCronExpression(
  state: ScheduleEditorState,
  expression: string,
  context: ScheduleEditorContext,
): ScheduleEditorTransition {
  const editZone = editorEditTimeZone(
    state,
    context.saved,
    context.hostTimeZone,
    context.systemZone,
  )
  const nextDraft: Schedule = {
    kind: 'cron',
    expression,
    timeZone: editZone,
  }
  return commitDraft(state, nextDraft, { segment: 'cron', expression }, context)
}
