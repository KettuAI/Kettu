import { describe, expect, it } from 'vitest'
import { DEFAULT_SCHEDULE, isOutdatedRoutine, revisedAt, type Schedule } from '@shared/routines'
import { nextRuns } from '@shared/schedule'
import {
  acceptRemoteSchedule,
  cancelScheduleClockText,
  chooseScheduleSegment,
  commitScheduleClockText,
  committedScheduleClock,
  createScheduleEditorState,
  displayedScheduleClock,
  editScheduleClockText,
  editorEditTimeZone,
  editorNow,
  isScheduleEditorDirty,
  refreshSuggestedOnce,
  revalidateScheduleEditor,
  schedulesEqual,
  setScheduleCronExpression,
  setScheduleDate,
  setScheduleEveryMinutes,
  setScheduleTime,
  syncExternalSchedule,
  syncScheduleEditorClock,
  toggleScheduleWeekday,
  validateScheduleEditor,
} from './routine-schedule-editor'

describe('routine schedule editor: one-shot clock consistency (#7145)', () => {
  const TZ = 'Asia/Shanghai'
  const BEFORE_NINE = Date.parse('2026-12-21T08:59:50+08:00')
  const AFTER_NINE = Date.parse('2026-12-21T09:00:05+08:00')

  it('rejects Once at 09:00 after 09:00 even before the shared clock ticks and never leaves parent on weekdays', () => {
    let parentSchedule: Schedule = { ...DEFAULT_SCHEDULE }
    let state = createScheduleEditorState({
      schedule: parentSchedule,
      saved: null,
      clockNow: BEFORE_NINE,
      liveNow: BEFORE_NINE,
      systemZone: TZ,
    })

    // Shared clock is still 08:59:50, while real wall time has advanced to 09:00:05.
    const switched = chooseScheduleSegment(state, 'once', {
      saved: null,
      liveNow: AFTER_NINE,
      systemZone: TZ,
    })
    state = switched.state

    expect(switched.problem).toEqual({ reason: 'past', field: 'time' })
    expect(validateScheduleEditor(state, null, undefined, TZ)).toEqual({
      reason: 'past',
      field: 'time',
    })
    expect(editorNow(state)).toBe(AFTER_NINE)
    expect(state.draft).toEqual({ kind: 'once', at: '2026-12-21T09:00', timeZone: TZ })

    // Parent form receives the current Once draft (never retains weekday recurrence).
    expect(switched.emitSchedule).toEqual({ kind: 'once', at: '2026-12-21T09:00', timeZone: TZ })
    parentSchedule = switched.emitSchedule!
    expect(parentSchedule.kind).toBe('once')

    // Re-syncing the echoed parent schedule keeps the exact same past problem and instant.
    state = syncExternalSchedule(state, parentSchedule, { saved: null, systemZone: TZ })
    expect(validateScheduleEditor(state, null, undefined, TZ)).toEqual({
      reason: 'past',
      field: 'time',
    })
  })

  it('rejects changing Once date from tomorrow 09:00 to today 09:00 after 09:00 without keeping tomorrow', () => {
    const tomorrowOnce: Schedule = { kind: 'once', at: '2026-12-22T09:00', timeZone: TZ }
    let parentSchedule: Schedule = tomorrowOnce
    const state = createScheduleEditorState({
      schedule: parentSchedule,
      saved: null,
      clockNow: BEFORE_NINE,
      liveNow: BEFORE_NINE,
      systemZone: TZ,
    })

    const pickedToday = setScheduleDate(state, '2026-12-21', {
      saved: null,
      liveNow: AFTER_NINE,
      systemZone: TZ,
    })

    expect(pickedToday.problem).toEqual({ reason: 'past', field: 'time' })
    expect(pickedToday.emitSchedule).toEqual({
      kind: 'once',
      at: '2026-12-21T09:00',
      timeZone: TZ,
    })
    parentSchedule = pickedToday.emitSchedule!
    expect(parentSchedule).not.toEqual(tomorrowOnce)
  })

  it('revalidates immediately when submit-time check catches an expired Once draft and recovers after picking a future time', () => {
    let state = createScheduleEditorState({
      schedule: { ...DEFAULT_SCHEDULE },
      saved: null,
      clockNow: BEFORE_NINE,
      liveNow: BEFORE_NINE,
      systemZone: TZ,
    })

    // Pick Once today 09:00 while it is still valid at 08:59:50.
    const validOnce = chooseScheduleSegment(state, 'once', {
      saved: null,
      liveNow: BEFORE_NINE,
      systemZone: TZ,
    })
    state = validOnce.state
    expect(validOnce.problem).toBeNull()
    expect(validOnce.emitSchedule).toEqual({ kind: 'once', at: '2026-12-21T09:00', timeZone: TZ })

    // 15 seconds pass before shared clock ticks; parent submits and forces revalidation at 09:00:05.
    state = revalidateScheduleEditor(state, AFTER_NINE)
    expect(editorNow(state)).toBe(AFTER_NINE)
    expect(validateScheduleEditor(state, null, undefined, TZ)).toEqual({
      reason: 'past',
      field: 'time',
    })
    // Draft stays intact so the user can adjust the time.
    expect(state.draft).toEqual({ kind: 'once', at: '2026-12-21T09:00', timeZone: TZ })

    // Adjusting time to 09:15 makes the draft valid again.
    const fixed = setScheduleTime(state, '09:15', {
      saved: null,
      liveNow: AFTER_NINE + 5_000,
      systemZone: TZ,
    })
    expect(fixed.problem).toBeNull()
    expect(fixed.emitSchedule).toEqual({ kind: 'once', at: '2026-12-21T09:15', timeZone: TZ })
  })

  it('does not emit an invalid past Once schedule for an existing routine while showing the error immediately', () => {
    const saved: Schedule = {
      kind: 'weekly',
      days: [1, 2, 3, 4, 5],
      time: '09:00',
      timeZone: TZ,
    }
    const state = createScheduleEditorState({
      schedule: saved,
      saved,
      hostTimeZone: TZ,
      clockNow: BEFORE_NINE,
      liveNow: BEFORE_NINE,
      systemZone: TZ,
    })

    const switched = chooseScheduleSegment(state, 'once', {
      saved,
      hostTimeZone: TZ,
      liveNow: AFTER_NINE,
      systemZone: TZ,
    })

    expect(switched.problem).toEqual({ reason: 'past', field: 'time' })
    expect(switched.emitSchedule).toBeNull()
    expect(validateScheduleEditor(switched.state, saved, TZ, TZ)).toEqual({
      reason: 'past',
      field: 'time',
    })
  })

  it('clears overrideNow when the shared periodic clock ticks to a new reading', () => {
    let state = createScheduleEditorState({
      schedule: { ...DEFAULT_SCHEDULE },
      saved: null,
      clockNow: BEFORE_NINE,
      liveNow: AFTER_NINE,
      systemZone: TZ,
    })
    expect(editorNow(state)).toBe(AFTER_NINE)

    const nextTick = Date.parse('2026-12-21T09:00:20+08:00')
    state = syncScheduleEditorClock(state, nextTick)
    expect(state.overrideNow).toBeNull()
    expect(editorNow(state)).toBe(nextTick)
    expect(syncScheduleEditorClock(state, nextTick)).toBe(state)
  })
})

describe('routine schedule editor: remote sync and conflict handling (#7146)', () => {
  const TZ = 'Asia/Shanghai'
  const NOW = Date.parse('2026-12-21T10:00:00+08:00')

  it('syncs idle editor to remote schedule change so editing only time preserves remote weekdays', () => {
    const initial: Schedule = {
      kind: 'weekly',
      days: [1, 2, 3, 4, 5],
      time: '09:00',
      timeZone: TZ,
    }
    let state = createScheduleEditorState({
      schedule: initial,
      saved: initial,
      hostTimeZone: TZ,
      clockNow: NOW,
      systemZone: TZ,
    })

    // Device B updates the routine to Fridays only at 14:30.
    const remoteUpdate: Schedule = {
      kind: 'weekly',
      days: [5],
      time: '14:30',
      timeZone: TZ,
    }
    state = syncExternalSchedule(state, remoteUpdate, {
      saved: remoteUpdate,
      hostTimeZone: TZ,
      systemZone: TZ,
    })

    expect(state.draft).toEqual(remoteUpdate)
    expect(state.days).toEqual([5])
    expect(state.time).toBe('14:30')
    expect(state.segment).toBe('weekly')
    expect(state.remoteConflict).toBeNull()
    expect(isScheduleEditorDirty(state)).toBe(false)

    // Device A edits only the clock to 15:00 -> must keep Fridays only ([5]).
    const edited = setScheduleTime(state, '15:00', {
      saved: remoteUpdate,
      hostTimeZone: TZ,
      liveNow: NOW + 1_000,
      systemZone: TZ,
    })
    expect(edited.problem).toBeNull()
    expect(edited.emitSchedule).toEqual({
      kind: 'weekly',
      days: [5],
      time: '15:00',
      timeZone: TZ,
    })
  })

  it('syncs idle editor across schedule kind transitions (weekly -> daily -> cron -> once -> every)', () => {
    const initial: Schedule = { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00', timeZone: TZ }
    let state = createScheduleEditorState({
      schedule: initial,
      saved: initial,
      hostTimeZone: TZ,
      clockNow: NOW,
      systemZone: TZ,
    })

    const dailyRemote: Schedule = {
      kind: 'weekly',
      days: [0, 1, 2, 3, 4, 5, 6],
      time: '08:00',
      timeZone: TZ,
    }
    state = syncExternalSchedule(state, dailyRemote, {
      saved: dailyRemote,
      hostTimeZone: TZ,
      systemZone: TZ,
    })
    expect(state.segment).toBe('daily')
    expect(state.time).toBe('08:00')
    const editedDaily = setScheduleTime(state, '08:30', {
      saved: dailyRemote,
      hostTimeZone: TZ,
      liveNow: NOW,
      systemZone: TZ,
    })
    expect(editedDaily.emitSchedule).toEqual({
      kind: 'weekly',
      days: [0, 1, 2, 3, 4, 5, 6],
      time: '08:30',
      timeZone: TZ,
    })

    // Confirm local daily edit so editor is idle again.
    state = syncExternalSchedule(editedDaily.state, editedDaily.emitSchedule!, {
      saved: editedDaily.emitSchedule!,
      hostTimeZone: TZ,
      systemZone: TZ,
    })

    const cronRemote: Schedule = {
      kind: 'cron',
      expression: '30 7 * * 1',
      timeZone: 'America/New_York',
    }
    state = syncExternalSchedule(state, cronRemote, {
      saved: cronRemote,
      hostTimeZone: TZ,
      systemZone: TZ,
    })
    expect(state.segment).toBe('cron')
    expect(state.expression).toBe('30 7 * * 1')
    expect(state.civilTimeZone).toBe('America/New_York')

    const onceRemote: Schedule = {
      kind: 'once',
      at: '2026-12-25T11:45',
      timeZone: 'Europe/London',
    }
    state = syncExternalSchedule(state, onceRemote, {
      saved: onceRemote,
      hostTimeZone: TZ,
      systemZone: TZ,
    })
    expect(state.segment).toBe('once')
    expect(state.date).toBe('2026-12-25')
    expect(state.time).toBe('11:45')
    expect(state.civilTimeZone).toBe('Europe/London')

    const everyRemote: Schedule = { kind: 'every', minutes: 30, from: NOW }
    state = syncExternalSchedule(state, everyRemote, {
      saved: everyRemote,
      hostTimeZone: TZ,
      systemZone: TZ,
    })
    expect(state.segment).toBe('every')
    expect(state.minutes).toBe(30)
    expect(state.from).toBe(NOW)
    expect(state.civilTimeZone).toBeUndefined()
  })

  it('preserves local unsaved edits and flags conflict when a remote update arrives while dirty', () => {
    const initial: Schedule = { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00', timeZone: TZ }
    let state = createScheduleEditorState({
      schedule: initial,
      saved: initial,
      hostTimeZone: TZ,
      clockNow: NOW,
      systemZone: TZ,
    })

    // User switches to Cron and types an invalid partial expression.
    state = chooseScheduleSegment(state, 'cron', {
      saved: initial,
      hostTimeZone: TZ,
      liveNow: NOW,
      systemZone: TZ,
    }).state
    const badCron = setScheduleCronExpression(state, '0 9 *', {
      saved: initial,
      hostTimeZone: TZ,
      liveNow: NOW,
      systemZone: TZ,
    })
    state = badCron.state
    expect(badCron.problem).not.toBeNull()
    expect(badCron.emitSchedule).toBeNull()
    expect(isScheduleEditorDirty(state)).toBe(true)

    // Remote device changes routine to Fridays 14:30 while user is mid-edit.
    const remoteUpdate: Schedule = { kind: 'weekly', days: [5], time: '14:30', timeZone: TZ }
    state = syncExternalSchedule(state, remoteUpdate, {
      saved: remoteUpdate,
      hostTimeZone: TZ,
      systemZone: TZ,
    })

    // Local draft is preserved; conflict is recorded; repeated sync with same prop is idempotent.
    expect(state.draft).toEqual({ kind: 'cron', expression: '0 9 *', timeZone: TZ })
    expect(state.expression).toBe('0 9 *')
    expect(state.remoteConflict).toEqual(remoteUpdate)
    expect(
      syncExternalSchedule(state, remoteUpdate, {
        saved: remoteUpdate,
        hostTimeZone: TZ,
        systemZone: TZ,
      }),
    ).toBe(state)

    // Accepting the remote schedule cleanly resets local state to the remote update.
    const accepted = acceptRemoteSchedule(state, {
      saved: remoteUpdate,
      hostTimeZone: TZ,
      systemZone: TZ,
    })
    expect(accepted.draft).toEqual(remoteUpdate)
    expect(accepted.days).toEqual([5])
    expect(accepted.time).toBe('14:30')
    expect(accepted.remoteConflict).toBeNull()
    expect(isScheduleEditorDirty(accepted)).toBe(false)
  })

  it('ignores stale in-flight local echo without clobbering newer edits or triggering false conflict', () => {
    const initial: Schedule = { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00', timeZone: TZ }
    let state = createScheduleEditorState({
      schedule: initial,
      saved: initial,
      hostTimeZone: TZ,
      clockNow: NOW,
      systemZone: TZ,
    })

    // Rapid local edits: 09:00 -> 10:00 -> 11:00 while both saves are in flight.
    const edit1 = setScheduleTime(state, '10:00', {
      saved: initial,
      hostTimeZone: TZ,
      liveNow: NOW,
      systemZone: TZ,
    })
    const edit2 = setScheduleTime(edit1.state, '11:00', {
      saved: initial,
      hostTimeZone: TZ,
      liveNow: NOW + 100,
      systemZone: TZ,
    })
    state = edit2.state

    // Re-rendering with unchanged `initial` prop before RPCs resolve keeps pending emits intact.
    expect(
      syncExternalSchedule(state, initial, {
        saved: initial,
        hostTimeZone: TZ,
        systemZone: TZ,
      }),
    ).toBe(state)

    // Late echo for edit1 (10:00) arrives first -> must not overwrite 11:00 or raise conflict.
    const afterEcho1 = syncExternalSchedule(state, edit1.emitSchedule!, {
      saved: edit1.emitSchedule!,
      hostTimeZone: TZ,
      systemZone: TZ,
    })
    expect(afterEcho1.draft).toEqual(edit2.emitSchedule)
    expect(afterEcho1.time).toBe('11:00')
    expect(afterEcho1.remoteConflict).toBeNull()
    expect(
      syncExternalSchedule(afterEcho1, edit1.emitSchedule!, {
        saved: edit1.emitSchedule!,
        hostTimeZone: TZ,
        systemZone: TZ,
      }),
    ).toBe(afterEcho1)

    // Echo for edit2 (11:00) arrives -> editor returns to clean state.
    const afterEcho2 = syncExternalSchedule(afterEcho1, edit2.emitSchedule!, {
      saved: edit2.emitSchedule!,
      hostTimeZone: TZ,
      systemZone: TZ,
    })
    expect(afterEcho2.hasLocalDraftEdit).toBe(false)
    expect(afterEcho2.pendingEmits).toEqual([])
    expect(afterEcho2.remoteConflict).toBeNull()
    expect(
      syncExternalSchedule(afterEcho2, edit2.emitSchedule!, {
        saved: edit2.emitSchedule!,
        hostTimeZone: TZ,
        systemZone: TZ,
      }),
    ).toBe(afterEcho2)
  })

  it('defers remote sync while editing or showing an invalid clock and adopts it on cancel', () => {
    const initial: Schedule = { kind: 'every', minutes: 60, from: NOW }
    let state = createScheduleEditorState({
      schedule: initial,
      saved: initial,
      hostTimeZone: TZ,
      clockNow: NOW,
      systemZone: TZ,
    })

    // User starts typing an incomplete clock value.
    const typing = editScheduleClockText(state, '14:', {
      saved: initial,
      hostTimeZone: TZ,
      liveNow: NOW,
      systemZone: TZ,
    })
    state = typing.state
    expect(typing.emitSchedule).toBeNull()
    expect(isScheduleEditorDirty(state)).toBe(true)

    // Remote update arrives while typing.
    const remote: Schedule = { kind: 'weekly', days: [5], time: '14:30', timeZone: TZ }
    state = syncExternalSchedule(state, remote, {
      saved: remote,
      hostTimeZone: TZ,
      systemZone: TZ,
    })
    expect(state.clockText).toBe('14:')
    expect(state.remoteConflict).toEqual(remote)

    // Blurring an invalid clock keeps the user's text with an error instead of silently reverting.
    const blurred = commitScheduleClockText(state, '14:', {
      saved: remote,
      hostTimeZone: TZ,
      liveNow: NOW,
      systemZone: TZ,
    })
    state = blurred.state
    expect(blurred.problem).toEqual({ reason: 'format', field: 'time', detail: 'use HH:mm' })
    expect(blurred.emitSchedule).toBeNull()
    expect(state.clockText).toBe('14:')
    expect(state.clockInvalid).toBe(true)

    // Cancelling (Escape) discards the invalid text and adopts the pending remote schedule.
    const cancelled = cancelScheduleClockText(state, {
      saved: remote,
      hostTimeZone: TZ,
      liveNow: NOW,
      systemZone: TZ,
    })
    state = cancelled.state
    expect(cancelled.emitSchedule).toBeNull()
    expect(cancelled.problem).toBeNull()
    expect(state.draft).toEqual(remote)
    expect(state.days).toEqual([5])
    expect(state.time).toBe('14:30')
    expect(state.clockText).toBeNull()
    expect(state.clockInvalid).toBe(false)
    expect(state.remoteConflict).toBeNull()
  })
})

describe('routine schedule editor: cross-timezone Every round-trip (#7147)', () => {
  const SHANGHAI = 'Asia/Shanghai'
  const HOST_UTC = 'UTC'
  const NOW = Date.parse('2026-12-21T00:00:00Z') // Monday 08:00 Asia/Shanghai

  it('preserves Asia/Shanghai timeZone across Weekly -> Every -> Weekly on a UTC remote host without 8h drift', () => {
    const saved: Schedule = {
      kind: 'weekly',
      days: [1, 2, 3, 4, 5],
      time: '09:00',
      timeZone: SHANGHAI,
    }
    const expectedFirstRun = Date.parse('2026-12-21T01:00:00Z') // 09:00 Asia/Shanghai
    expect(nextRuns(saved, NOW, { count: 1, timeZone: HOST_UTC })[0]?.at).toBe(expectedFirstRun)

    let state = createScheduleEditorState({
      schedule: saved,
      saved,
      hostTimeZone: HOST_UTC,
      clockNow: NOW,
      systemZone: SHANGHAI,
    })

    // Switch Weekly -> Every and simulate the UTC host echoing the Every schedule back.
    const toEvery = chooseScheduleSegment(state, 'every', {
      saved,
      hostTimeZone: HOST_UTC,
      liveNow: NOW,
      systemZone: SHANGHAI,
    })
    expect(toEvery.emitSchedule?.kind).toBe('every')
    state = syncExternalSchedule(toEvery.state, toEvery.emitSchedule!, {
      saved: toEvery.emitSchedule!,
      hostTimeZone: HOST_UTC,
      systemZone: SHANGHAI,
    })
    expect(editorEditTimeZone(state, toEvery.emitSchedule!, HOST_UTC, SHANGHAI)).toBe(SHANGHAI)

    // Switch Every -> Weekly: must restore Asia/Shanghai instead of falling back to UTC host zone.
    const backToWeekly = chooseScheduleSegment(state, 'weekly', {
      saved: toEvery.emitSchedule!,
      hostTimeZone: HOST_UTC,
      liveNow: NOW + 1_000,
      systemZone: SHANGHAI,
    })
    expect(backToWeekly.emitSchedule).toEqual({
      kind: 'weekly',
      days: [1, 2, 3, 4, 5],
      time: '09:00',
      timeZone: SHANGHAI,
    })
    expect(nextRuns(backToWeekly.emitSchedule!, NOW, { count: 1, timeZone: HOST_UTC })[0]?.at).toBe(
      expectedFirstRun,
    )

    // Switching Every -> Daily / Once / Cron also keeps Asia/Shanghai.
    const backToEvery = chooseScheduleSegment(backToWeekly.state, 'every', {
      saved: backToWeekly.emitSchedule!,
      hostTimeZone: HOST_UTC,
      liveNow: NOW + 2_000,
      systemZone: SHANGHAI,
    }).state
    expect(
      chooseScheduleSegment(backToEvery, 'daily', {
        saved: backToEvery.draft,
        hostTimeZone: HOST_UTC,
        liveNow: NOW + 3_000,
        systemZone: SHANGHAI,
      }).state.draft,
    ).toMatchObject({ kind: 'weekly', timeZone: SHANGHAI })
    expect(
      chooseScheduleSegment(backToEvery, 'once', {
        saved: backToEvery.draft,
        hostTimeZone: HOST_UTC,
        liveNow: NOW + 3_000,
        systemZone: SHANGHAI,
      }).state.draft,
    ).toMatchObject({ kind: 'once', timeZone: SHANGHAI })
    expect(
      chooseScheduleSegment(backToEvery, 'cron', {
        saved: backToEvery.draft,
        hostTimeZone: HOST_UTC,
        liveNow: NOW + 3_000,
        systemZone: SHANGHAI,
      }).state.draft,
    ).toMatchObject({ kind: 'cron', timeZone: SHANGHAI })
  })

  it('keeps the existing host fallback when a routine originally started as Every', () => {
    const savedEvery: Schedule = { kind: 'every', minutes: 60, from: NOW }
    const state = createScheduleEditorState({
      schedule: savedEvery,
      saved: savedEvery,
      hostTimeZone: HOST_UTC,
      clockNow: NOW,
      systemZone: SHANGHAI,
    })

    const toWeekly = chooseScheduleSegment(state, 'weekly', {
      saved: savedEvery,
      hostTimeZone: HOST_UTC,
      liveNow: NOW,
      systemZone: SHANGHAI,
    })
    expect(toWeekly.emitSchedule).toEqual({
      kind: 'weekly',
      days: [1, 2, 3, 4, 5],
      time: '09:00',
      timeZone: HOST_UTC,
    })
  })

  it('preserves a duplicated routine explicit timeZone across Every on New routine', () => {
    const duplicated: Schedule = {
      kind: 'weekly',
      days: [1, 3, 5],
      time: '09:00',
      timeZone: 'America/New_York',
    }
    let state = createScheduleEditorState({
      schedule: duplicated,
      saved: null,
      clockNow: NOW,
      systemZone: SHANGHAI,
    })

    state = chooseScheduleSegment(state, 'every', {
      saved: null,
      liveNow: NOW,
      systemZone: SHANGHAI,
    }).state
    state = setScheduleEveryMinutes(state, 30, {
      saved: null,
      liveNow: NOW,
      systemZone: SHANGHAI,
    }).state
    const back = chooseScheduleSegment(state, 'weekly', {
      saved: null,
      liveNow: NOW,
      systemZone: SHANGHAI,
    })
    expect(back.emitSchedule).toEqual({
      kind: 'weekly',
      days: [1, 3, 5],
      time: '09:00',
      timeZone: 'America/New_York',
    })
  })
})

describe('routine schedule editor: checking all 7 days and unchecking in Weekly (#7148)', () => {
  const TZ = 'Asia/Shanghai'
  const NOW = Date.parse('2026-12-21T10:00:00+08:00')

  it('keeps Weekly mode editable after checking Saturday and Sunday and allows unchecking any day', () => {
    let state = createScheduleEditorState({
      schedule: { ...DEFAULT_SCHEDULE },
      saved: null,
      clockNow: NOW,
      systemZone: TZ,
    })
    expect(state.segment).toBe('weekly')
    expect(state.days).toEqual([1, 2, 3, 4, 5])

    // Check Saturday (6), then Sunday (0) -> all 7 days selected.
    const withSat = toggleScheduleWeekday(state, 6, { saved: null, liveNow: NOW, systemZone: TZ })!
    state = withSat.state
    expect(state.segment).toBe('weekly')
    expect(state.days).toEqual([1, 2, 3, 4, 5, 6])

    const withAllSeven = toggleScheduleWeekday(state, 0, {
      saved: null,
      liveNow: NOW,
      systemZone: TZ,
    })!
    state = withAllSeven.state
    expect(state.segment).toBe('weekly')
    expect(state.days).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect(withAllSeven.emitSchedule).toEqual({
      kind: 'weekly',
      days: [0, 1, 2, 3, 4, 5, 6],
      time: '09:00',
      timeZone: TZ,
    })

    // Switching to Daily and back to Weekly still opens Weekly with all 7 weekday buttons.
    const toDaily = chooseScheduleSegment(state, 'daily', {
      saved: null,
      liveNow: NOW,
      systemZone: TZ,
    })
    expect(toDaily.state.segment).toBe('daily')

    const backToWeekly = chooseScheduleSegment(toDaily.state, 'weekly', {
      saved: null,
      liveNow: NOW,
      systemZone: TZ,
    })
    expect(backToWeekly.state.segment).toBe('weekly')
    expect(backToWeekly.state.days).toEqual([0, 1, 2, 3, 4, 5, 6])

    // Unchecking Sunday (0) works cleanly.
    const uncheckedSunday = toggleScheduleWeekday(backToWeekly.state, 0, {
      saved: null,
      liveNow: NOW,
      systemZone: TZ,
    })!
    expect(uncheckedSunday.state.segment).toBe('weekly')
    expect(uncheckedSunday.state.days).toEqual([1, 2, 3, 4, 5, 6])
    expect(uncheckedSunday.emitSchedule).toEqual({
      kind: 'weekly',
      days: [1, 2, 3, 4, 5, 6],
      time: '09:00',
      timeZone: TZ,
    })
  })

  it('keeps Weekly mode open on an existing routine even after host echoes back the 7-day schedule', () => {
    const saved: Schedule = { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00', timeZone: TZ }
    let state = createScheduleEditorState({
      schedule: saved,
      saved,
      hostTimeZone: TZ,
      clockNow: NOW,
      systemZone: TZ,
    })

    const t1 = toggleScheduleWeekday(state, 6, {
      saved,
      hostTimeZone: TZ,
      liveNow: NOW,
      systemZone: TZ,
    })!
    state = syncExternalSchedule(t1.state, t1.emitSchedule!, {
      saved: t1.emitSchedule!,
      hostTimeZone: TZ,
      systemZone: TZ,
    })
    const t2 = toggleScheduleWeekday(state, 0, {
      saved: t1.emitSchedule!,
      hostTimeZone: TZ,
      liveNow: NOW,
      systemZone: TZ,
    })!
    state = syncExternalSchedule(t2.state, t2.emitSchedule!, {
      saved: t2.emitSchedule!,
      hostTimeZone: TZ,
      systemZone: TZ,
    })

    expect(state.segment).toBe('weekly')
    expect(state.days).toEqual([0, 1, 2, 3, 4, 5, 6])

    const unchecked = toggleScheduleWeekday(state, 1, {
      saved: t2.emitSchedule!,
      hostTimeZone: TZ,
      liveNow: NOW,
      systemZone: TZ,
    })!
    expect(unchecked.state.segment).toBe('weekly')
    expect(unchecked.emitSchedule).toEqual({
      kind: 'weekly',
      days: [0, 2, 3, 4, 5, 6],
      time: '09:00',
      timeZone: TZ,
    })
  })

  it('opens an existing Daily routine in Daily mode, restores default weekdays on Weekly, and forbids unchecking the last day', () => {
    const savedDaily: Schedule = {
      kind: 'weekly',
      days: [0, 1, 2, 3, 4, 5, 6],
      time: '09:00',
      timeZone: TZ,
    }
    let state = createScheduleEditorState({
      schedule: savedDaily,
      saved: savedDaily,
      hostTimeZone: TZ,
      clockNow: NOW,
      systemZone: TZ,
    })
    expect(state.segment).toBe('daily')

    const toWeekly = chooseScheduleSegment(state, 'weekly', {
      saved: savedDaily,
      hostTimeZone: TZ,
      liveNow: NOW,
      systemZone: TZ,
    })
    state = toWeekly.state
    expect(state.segment).toBe('weekly')
    expect(state.days).toEqual([1, 2, 3, 4, 5])

    // Unchecking down to a single day succeeds; unchecking the final day is ignored.
    for (const day of [2, 3, 4, 5]) {
      state = toggleScheduleWeekday(state, day, {
        saved: savedDaily,
        hostTimeZone: TZ,
        liveNow: NOW,
        systemZone: TZ,
      })!.state
    }
    expect(state.days).toEqual([1])
    expect(
      toggleScheduleWeekday(state, 1, {
        saved: savedDaily,
        hostTimeZone: TZ,
        liveNow: NOW,
        systemZone: TZ,
      }),
    ).toBeNull()
  })

  it('treats weekday arrays as order-insensitive in schedulesEqual', () => {
    expect(
      schedulesEqual(
        { kind: 'weekly', days: [5, 1, 3], time: '09:00', timeZone: TZ },
        { kind: 'weekly', days: [1, 3, 5], time: '09:00', timeZone: TZ },
      ),
    ).toBe(true)
    expect(
      schedulesEqual(
        { kind: 'weekly', days: [1, 3, 5], time: '09:00', timeZone: TZ },
        { kind: 'weekly', days: [1, 3, 5], time: '09:00', timeZone: 'UTC' },
      ),
    ).toBe(false)
  })
})

describe('routine schedule editor: retyping the counted-from time (#8761)', () => {
  it('keeps the original start when the same time is typed again, and moves it for another', () => {
    const start = new Date(2026, 11, 21, 14, 30).getTime()
    const now = new Date(2026, 11, 22, 15, 0).getTime()
    const saved: Schedule = { kind: 'every', minutes: 50, from: start }
    const context = { saved, liveNow: now }
    let state = createScheduleEditorState({ schedule: saved, saved, clockNow: now })

    const cleared = editScheduleClockText(state, '', context)
    const retyped = commitScheduleClockText(cleared.state, '1430', context)
    expect(retyped.state.draft).toEqual(saved)
    expect(retyped.emitSchedule).toBeNull()
    expect(displayedScheduleClock(retyped.state, now)).toBe('14:30')

    // Changing to another time moves start to today; typing the original time again restores it.
    const moved = commitScheduleClockText(state, '1:30', context)
    const today = new Date(2026, 11, 22, 1, 30).getTime()
    expect(moved.emitSchedule).toEqual({ kind: 'every', minutes: 50, from: today })
    state = syncExternalSchedule(moved.state, moved.emitSchedule!, context)
    expect(displayedScheduleClock(state, now)).toBe('01:30')

    const editingBack = editScheduleClockText(state, '14:30', context)
    const finished = commitScheduleClockText(editingBack.state, '14:30', context)
    expect(finished.emitSchedule).toEqual({
      kind: 'every',
      minutes: 50,
      from: new Date(2026, 11, 22, 14, 30).getTime(),
    })
  })
})

describe('routine schedule editor: direct clock text validation (#10576)', () => {
  const TZ = 'Asia/Shanghai'
  const NOW = Date.parse('2026-12-21T07:00:00+08:00')

  it('normalizes 8:00, 08:00, and 0800 on commit across daily, weekly, once, and every', () => {
    const daily: Schedule = {
      kind: 'weekly',
      days: [0, 1, 2, 3, 4, 5, 6],
      time: '09:00',
      timeZone: TZ,
    }
    const ctx = { saved: daily, hostTimeZone: TZ, liveNow: NOW, systemZone: TZ }
    let state = createScheduleEditorState({
      schedule: daily,
      saved: daily,
      hostTimeZone: TZ,
      clockNow: NOW,
      systemZone: TZ,
    })

    // Typing does not prematurely mark invalid or save.
    const typing = editScheduleClockText(state, '8:0', ctx)
    expect(typing.problem).toBeNull()
    expect(typing.emitSchedule).toBeNull()
    expect(displayedScheduleClock(typing.state, NOW)).toBe('8:0')

    // Committing '8:00' normalizes to '08:00' and emits.
    const committed = commitScheduleClockText(typing.state, '8:00', ctx)
    expect(committed.problem).toBeNull()
    expect(displayedScheduleClock(committed.state, NOW)).toBe('08:00')
    expect(committed.emitSchedule).toEqual({ ...daily, time: '08:00' })

    // Committing '0800' in Once normalizes to '08:00'.
    state = chooseScheduleSegment(committed.state, 'once', ctx).state
    const onceCommitted = commitScheduleClockText(state, '0800', ctx)
    expect(onceCommitted.problem).toBeNull()
    expect(onceCommitted.emitSchedule).toEqual({
      kind: 'once',
      at: '2026-12-21T08:00',
      timeZone: TZ,
    })
  })

  it('keeps invalid typed text without silently changing or saving it, and recovers when fixed', () => {
    const weekly: Schedule = { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00', timeZone: TZ }
    const ctx = { saved: weekly, hostTimeZone: TZ, liveNow: NOW, systemZone: TZ }
    let state = createScheduleEditorState({
      schedule: weekly,
      saved: weekly,
      hostTimeZone: TZ,
      clockNow: NOW,
      systemZone: TZ,
    })

    for (const bad of ['800', '24:00', '8:60', '']) {
      const invalid = commitScheduleClockText(state, bad, ctx)
      expect(invalid.problem).toEqual({ reason: 'format', field: 'time', detail: 'use HH:mm' })
      expect(invalid.emitSchedule).toBeNull()
      expect(displayedScheduleClock(invalid.state, NOW)).toBe(bad)
      expect(committedScheduleClock(invalid.state, NOW)).toBe('09:00')
      expect(invalid.state.draft).toEqual(weekly)
      state = invalid.state
    }

    // Toggling a weekday while clock is invalid must not emit an unvalidated schedule.
    const toggled = toggleScheduleWeekday(state, 6, ctx)!
    expect(toggled.problem).toEqual({ reason: 'format', field: 'time', detail: 'use HH:mm' })
    expect(toggled.emitSchedule).toBeNull()

    // Fixing to a valid time clears the error and commits with the updated weekdays.
    const fixed = commitScheduleClockText(toggled.state, ' 8：15 ', ctx)
    expect(fixed.problem).toBeNull()
    expect(displayedScheduleClock(fixed.state, NOW)).toBe('08:15')
    expect(fixed.emitSchedule).toEqual({
      kind: 'weekly',
      days: [1, 2, 3, 4, 5, 6],
      time: '08:15',
      timeZone: TZ,
    })
  })
})

describe('routine schedule editor: answers in reverse order (#8763)', () => {
  it('keeps the last edit when the answer to an earlier one arrives after it', () => {
    const now = Date.UTC(2026, 11, 22, 12)
    const every = (minutes: number): Schedule => ({ kind: 'every', minutes, from: now })
    const saved = every(50)
    const context = { saved, liveNow: now }
    let held = { updatedAt: now, schedule: saved }
    let state = createScheduleEditorState({ schedule: saved, saved, clockNow: now })
    // The page shows the routine it holds, which only a routine that is not outdated replaces.
    const receive = (incoming: typeof held): void => {
      if (!isOutdatedRoutine(held, incoming)) held = incoming
      state = syncExternalSchedule(state, held.schedule, { saved: held.schedule })
    }

    const first = setScheduleEveryMinutes(state, 20, context)
    const second = setScheduleEveryMinutes(first.state, 30, context)
    state = second.state

    // The host saves both within one millisecond, and answers the second first.
    const early = { updatedAt: revisedAt(held, now), schedule: first.emitSchedule! }
    const late = { updatedAt: revisedAt(early, now), schedule: second.emitSchedule! }
    receive(late)
    receive(early)
    expect(held.schedule).toEqual(every(30))
    expect(state.draft).toEqual(every(30))
    expect(state.minutes).toBe(30)
    expect(isScheduleEditorDirty(state)).toBe(false)

    // A change made elsewhere afterwards still shows, even back to the earlier value.
    receive({ updatedAt: revisedAt(late, now - 60_000), schedule: every(20) })
    expect(state.draft).toEqual(every(20))
  })
})

describe('routine schedule editor: Escape after invalid time (#11483)', () => {
  const TZ = 'UTC'
  const FRIDAY_10AM = Date.UTC(2026, 11, 25, 10, 0, 0)

  it('emits pending weekday edits once when Escape restores a valid clock and aligns preview with saved', () => {
    const saved: Schedule = { kind: 'weekly', days: [1], time: '09:00', timeZone: TZ }
    const ctx = { saved, hostTimeZone: TZ, liveNow: FRIDAY_10AM, systemZone: TZ }
    let state = createScheduleEditorState({
      schedule: saved,
      saved,
      hostTimeZone: TZ,
      clockNow: FRIDAY_10AM,
      systemZone: TZ,
    })

    // Type invalid time and commit -> error shown, nothing emitted.
    const invalid = commitScheduleClockText(state, '24:00', ctx)
    expect(invalid.problem).toEqual({ reason: 'format', field: 'time', detail: 'use HH:mm' })
    expect(invalid.emitSchedule).toBeNull()
    state = invalid.state

    // Select Saturday while clock is invalid -> draft updates, still blocked from emitting.
    const toggled = toggleScheduleWeekday(state, 6, ctx)!
    expect(toggled.problem).toEqual({ reason: 'format', field: 'time', detail: 'use HH:mm' })
    expect(toggled.emitSchedule).toBeNull()
    state = toggled.state

    // Escape restores 09:00 and immediately emits [1, 6] so saved matches preview (Dec 26).
    const cancelled = cancelScheduleClockText(state, ctx)
    expect(cancelled.problem).toBeNull()
    expect(displayedScheduleClock(cancelled.state, FRIDAY_10AM)).toBe('09:00')
    expect(cancelled.emitSchedule).toEqual({
      kind: 'weekly',
      days: [1, 6],
      time: '09:00',
      timeZone: TZ,
    })
    const previewNext = nextRuns(cancelled.state.draft, FRIDAY_10AM, { count: 1, timeZone: TZ })[0]!
      .at
    const savedNext = nextRuns(cancelled.emitSchedule!, FRIDAY_10AM, { count: 1, timeZone: TZ })[0]!
      .at
    expect(previewNext).toBe(savedNext)
    expect(new Date(savedNext).toISOString()).toBe('2026-12-26T09:00:00.000Z')
  })

  it('does not emit when Escape cancels an invalid time without other edits or when toggled back', () => {
    const saved: Schedule = { kind: 'weekly', days: [1], time: '09:00', timeZone: TZ }
    const ctx = { saved, hostTimeZone: TZ, liveNow: FRIDAY_10AM, systemZone: TZ }
    let state = createScheduleEditorState({
      schedule: saved,
      saved,
      hostTimeZone: TZ,
      clockNow: FRIDAY_10AM,
      systemZone: TZ,
    })

    // Invalid time only -> Escape must not emit.
    state = commitScheduleClockText(state, '24:00', ctx).state
    const cancelledOnlyTime = cancelScheduleClockText(state, ctx)
    expect(cancelledOnlyTime.problem).toBeNull()
    expect(cancelledOnlyTime.emitSchedule).toBeNull()
    expect(isScheduleEditorDirty(cancelledOnlyTime.state)).toBe(false)

    // Repeat with another invalid time, toggle Saturday on then off -> still matches saved, no emit.
    state = commitScheduleClockText(cancelledOnlyTime.state, '99:99', ctx).state
    state = toggleScheduleWeekday(state, 6, ctx)!.state
    state = toggleScheduleWeekday(state, 6, ctx)!.state
    const cancelledReverted = cancelScheduleClockText(state, ctx)
    expect(cancelledReverted.problem).toBeNull()
    expect(cancelledReverted.emitSchedule).toBeNull()
    expect(isScheduleEditorDirty(cancelledReverted.state)).toBe(false)
  })

  it('handles Daily, Once (cross-month future and past), and Every on Escape after invalid time', () => {
    // Daily: cancelling invalid time restores 09:00 without extra emit.
    const daily: Schedule = {
      kind: 'weekly',
      days: [0, 1, 2, 3, 4, 5, 6],
      time: '09:00',
      timeZone: TZ,
    }
    const dailyCtx = { saved: daily, hostTimeZone: TZ, liveNow: FRIDAY_10AM, systemZone: TZ }
    let dailyState = createScheduleEditorState({
      schedule: daily,
      saved: daily,
      hostTimeZone: TZ,
      clockNow: FRIDAY_10AM,
      systemZone: TZ,
    })
    dailyState = commitScheduleClockText(dailyState, '25:00', dailyCtx).state
    const dailyCancelled = cancelScheduleClockText(dailyState, dailyCtx)
    expect(dailyCancelled.problem).toBeNull()
    expect(dailyCancelled.emitSchedule).toBeNull()
    expect(displayedScheduleClock(dailyCancelled.state, FRIDAY_10AM)).toBe('09:00')

    // Once: invalid time + pick a date next month -> Escape restores 09:00 and emits new Once date.
    const onceSaved: Schedule = { kind: 'once', at: '2026-12-28T09:00', timeZone: TZ }
    const onceCtx = { saved: onceSaved, hostTimeZone: TZ, liveNow: FRIDAY_10AM, systemZone: TZ }
    let onceState = createScheduleEditorState({
      schedule: onceSaved,
      saved: onceSaved,
      hostTimeZone: TZ,
      clockNow: FRIDAY_10AM,
      systemZone: TZ,
    })
    onceState = commitScheduleClockText(onceState, '24:00', onceCtx).state
    const pickedNextMonth = setScheduleDate(onceState, '2027-01-15', onceCtx)
    expect(pickedNextMonth.emitSchedule).toBeNull()
    const onceCancelled = cancelScheduleClockText(pickedNextMonth.state, onceCtx)
    expect(onceCancelled.problem).toBeNull()
    expect(onceCancelled.emitSchedule).toEqual({
      kind: 'once',
      at: '2027-01-15T09:00',
      timeZone: TZ,
    })

    // Once: invalid time + pick today (09:00 is already past at 10:00) -> Escape surfaces past error, no emit.
    let oncePastState = createScheduleEditorState({
      schedule: onceSaved,
      saved: onceSaved,
      hostTimeZone: TZ,
      clockNow: FRIDAY_10AM,
      systemZone: TZ,
    })
    oncePastState = commitScheduleClockText(oncePastState, '24:00', onceCtx).state
    oncePastState = setScheduleDate(oncePastState, '2026-12-25', onceCtx).state
    const oncePastCancelled = cancelScheduleClockText(oncePastState, onceCtx)
    expect(oncePastCancelled.problem).toEqual({ reason: 'past', field: 'time' })
    expect(oncePastCancelled.emitSchedule).toBeNull()

    // Every: invalid time + change interval -> Escape restores counted-from time and emits new interval.
    const everySaved: Schedule = { kind: 'every', minutes: 60, from: FRIDAY_10AM }
    const everyCtx = { saved: everySaved, hostTimeZone: TZ, liveNow: FRIDAY_10AM, systemZone: TZ }
    let everyState = createScheduleEditorState({
      schedule: everySaved,
      saved: everySaved,
      hostTimeZone: TZ,
      clockNow: FRIDAY_10AM,
      systemZone: TZ,
    })
    everyState = commitScheduleClockText(everyState, '24:00', everyCtx).state
    const changedMinutes = setScheduleEveryMinutes(everyState, 30, everyCtx)
    expect(changedMinutes.emitSchedule).toBeNull()
    const everyCancelled = cancelScheduleClockText(changedMinutes.state, everyCtx)
    expect(everyCancelled.problem).toBeNull()
    expect(everyCancelled.emitSchedule).toEqual({
      kind: 'every',
      minutes: 30,
      from: FRIDAY_10AM,
    })
  })

  it('avoids duplicating an already in-flight emit while still emitting newer edits on Escape', () => {
    const saved: Schedule = { kind: 'weekly', days: [1], time: '09:00', timeZone: TZ }
    const ctx = { saved, hostTimeZone: TZ, liveNow: FRIDAY_10AM, systemZone: TZ }
    let state = createScheduleEditorState({
      schedule: saved,
      saved,
      hostTimeZone: TZ,
      clockNow: FRIDAY_10AM,
      systemZone: TZ,
    })

    // Valid toggle emits [1, 6] immediately (in-flight; host has not echoed yet).
    const first = toggleScheduleWeekday(state, 6, ctx)!
    expect(first.emitSchedule).toEqual({
      kind: 'weekly',
      days: [1, 6],
      time: '09:00',
      timeZone: TZ,
    })
    state = first.state

    // Invalid clock + Escape without another edit must not re-emit [1, 6].
    state = commitScheduleClockText(state, '24:00', ctx).state
    const noDup = cancelScheduleClockText(state, ctx)
    expect(noDup.problem).toBeNull()
    expect(noDup.emitSchedule).toBeNull()

    // Invalid clock + toggle Sunday + Escape emits [0, 1, 6] once.
    state = commitScheduleClockText(noDup.state, '24:00', ctx).state
    state = toggleScheduleWeekday(state, 0, ctx)!.state
    const withSunday = cancelScheduleClockText(state, ctx)
    expect(withSunday.problem).toBeNull()
    expect(withSunday.emitSchedule).toEqual({
      kind: 'weekly',
      days: [0, 1, 6],
      time: '09:00',
      timeZone: TZ,
    })
  })

  it('does not redundantly emit on Escape for a new routine whose draft was already synced', () => {
    const initial: Schedule = { kind: 'weekly', days: [1], time: '09:00', timeZone: TZ }
    const ctx = { saved: null, liveNow: FRIDAY_10AM, systemZone: TZ }
    let state = createScheduleEditorState({
      schedule: initial,
      saved: null,
      clockNow: FRIDAY_10AM,
      systemZone: TZ,
    })

    state = commitScheduleClockText(state, '24:00', ctx).state
    const toggled = toggleScheduleWeekday(state, 6, ctx)!
    expect(toggled.emitSchedule).toEqual({
      kind: 'weekly',
      days: [1, 6],
      time: '09:00',
      timeZone: TZ,
    })
    // Parent form echoes toggled schedule back while clock is still invalid.
    state = syncExternalSchedule(toggled.state, toggled.emitSchedule!, {
      saved: null,
      systemZone: TZ,
    })

    const cancelled = cancelScheduleClockText(state, ctx)
    expect(cancelled.problem).toBeNull()
    expect(cancelled.emitSchedule).toBeNull()
    expect(cancelled.state.draft).toEqual({
      kind: 'weekly',
      days: [1, 6],
      time: '09:00',
      timeZone: TZ,
    })
  })
})

describe("routine schedule editor: a new routine's Once time (#11742)", () => {
  const TZ = 'Asia/Shanghai'
  const NEW_YORK = 'America/New_York'
  const ctx = (liveNow: number, systemZone = TZ) => ({ saved: null, liveNow, systemZone })

  function fresh(now: number, schedule: Schedule = { ...DEFAULT_SCHEDULE }, zone = TZ) {
    return createScheduleEditorState({
      schedule,
      saved: null,
      clockNow: now,
      liveNow: now,
      systemZone: zone,
    })
  }
  function toOnce(now: number, schedule?: Schedule, zone = TZ) {
    return chooseScheduleSegment(fresh(now, schedule, zone), 'once', ctx(now, zone), true)
  }

  it('suggests the next whole hour with a few minutes to spare', () => {
    const at = toOnce(Date.parse('2026-12-21T12:29:27+08:00'))
    expect(at.problem).toBeNull()
    expect(at.state.draft).toEqual({ kind: 'once', at: '2026-12-21T13:00', timeZone: TZ })
    expect(at.emitSchedule).toEqual(at.state.draft)
    expect(displayedScheduleClock(at.state, Date.now())).toBe('13:00')

    const close = toOnce(Date.parse('2026-12-21T12:57:00+08:00'))
    expect(close.state.draft).toMatchObject({ at: '2026-12-21T14:00' })
    // Even before 09:00 it is the next hour, not the recurring default.
    const early = toOnce(Date.parse('2026-12-21T06:10:00+08:00'))
    expect(early.state.draft).toMatchObject({ at: '2026-12-21T07:00' })
  })

  it('crosses into the next day and year', () => {
    const night = toOnce(Date.parse('2026-12-20T23:40:00+08:00'))
    expect(night.state.draft).toMatchObject({ at: '2026-12-21T00:00' })
    const last = toOnce(Date.parse('2026-12-31T23:57:00+08:00'))
    expect(last.problem).toBeNull()
    expect(last.state.draft).toEqual({ kind: 'once', at: '2027-01-01T01:00', timeZone: TZ })
  })

  it("counts in the routine's own time zone rather than the computer's", () => {
    const weekly: Schedule = { kind: 'weekly', days: [1], time: '09:00', timeZone: NEW_YORK }
    const next = toOnce(Date.parse('2026-12-21T10:15:40-05:00'), weekly)
    expect(next.state.draft).toEqual({ kind: 'once', at: '2026-12-21T11:00', timeZone: NEW_YORK })
  })

  it('skips the second showing of an hour a clock turned back, and the hour it jumps over', () => {
    // 01:30 EDT, the first 01:30 of the night: the next 01:00 is its second, already past, showing.
    const back = toOnce(Date.parse('2026-11-01T01:30:00-04:00'), undefined, NEW_YORK)
    expect(back.problem).toBeNull()
    expect(back.state.draft).toMatchObject({ at: '2026-11-01T02:00' })
    // 01:30 EST on the night clocks go forward: 02:00 never shows, so 03:00.
    const forward = toOnce(Date.parse('2026-03-08T01:30:00-05:00'), undefined, NEW_YORK)
    expect(forward.state.draft).toMatchObject({ at: '2026-03-08T03:00' })
  })

  it.each(['weekly', 'daily'] as const)(
    'never comes back to a past time, once → %s → once, again and again',
    (other) => {
      let now = Date.parse('2026-12-21T12:29:27+08:00')
      let state = toOnce(now).state
      for (let round = 0; round < 3; round += 1) {
        now += 20 * 60_000
        const away = chooseScheduleSegment(state, other, ctx(now), true)
        // The recurring kind keeps its own 09:00.
        expect(away.state.draft).toMatchObject({ kind: 'weekly', time: '09:00' })
        expect(away.problem).toBeNull()
        const back = chooseScheduleSegment(away.state, 'once', ctx(now), true)
        expect(back.problem).toBeNull()
        state = back.state
      }
      // 13:00 while it had over a minute left, then on to the next hour.
      expect(state.draft).toMatchObject({ at: '2026-12-21T14:00' })
    },
  )

  it('moves a suggested time on as it is about to pass while the form stays open', () => {
    const first = toOnce(Date.parse('2026-12-21T12:29:27+08:00')).state
    const still = syncScheduleEditorClock(first, Date.parse('2026-12-21T12:58:30+08:00'))
    expect(refreshSuggestedOnce(still, ctx(Date.parse('2026-12-21T12:58:30+08:00')))).toBeNull()

    const late = Date.parse('2026-12-21T12:59:10+08:00')
    const moved = refreshSuggestedOnce(syncScheduleEditorClock(first, late), ctx(late))
    expect(moved?.problem).toBeNull()
    expect(moved?.state.draft).toEqual({ kind: 'once', at: '2026-12-21T14:00', timeZone: TZ })
    expect(moved?.emitSchedule).toEqual(moved?.state.draft)

    // Past it by the time the submit check runs: moved on all the same.
    const after = Date.parse('2026-12-21T13:00:20+08:00')
    const checked = revalidateScheduleEditor(first, after)
    expect(refreshSuggestedOnce(checked, ctx(after))?.state.draft).toMatchObject({
      at: '2026-12-21T14:00',
    })
  })

  it('leaves a time the owner picked alone, and still rejects it once past', () => {
    const now = Date.parse('2026-12-21T12:29:27+08:00')
    const first = toOnce(now).state
    const picked = setScheduleTime(first, '12:45', ctx(now))
    expect(picked.problem).toBeNull()
    const late = Date.parse('2026-12-21T12:50:00+08:00')
    const stayed = syncScheduleEditorClock(picked.state, late)
    expect(refreshSuggestedOnce(stayed, ctx(late))).toBeNull()
    expect(validateScheduleEditor(stayed, null, undefined, TZ)).toEqual({
      reason: 'past',
      field: 'time',
    })
    const away = chooseScheduleSegment(stayed, 'weekly', ctx(late), true)
    const back = chooseScheduleSegment(away.state, 'once', ctx(late), true)
    expect(back.state.draft).toMatchObject({ at: '2026-12-21T12:45' })
    expect(back.problem).toEqual({ reason: 'past', field: 'time' })

    const pastByHand = setScheduleTime(first, '08:30', ctx(now))
    expect(pastByHand.problem).toEqual({ reason: 'past', field: 'time' })
    const otherDay = setScheduleDate(first, '2026-12-20', ctx(now))
    expect(otherDay.problem).toEqual({ reason: 'past', field: 'date' })
  })

  it("keeps Weekly's clock and Once's apart", () => {
    const now = Date.parse('2026-12-21T12:29:27+08:00')
    const first = toOnce(now).state
    const picked = setScheduleTime(first, '16:15', ctx(now)).state
    const weekly = chooseScheduleSegment(picked, 'weekly', ctx(now), true)
    expect(weekly.state.draft).toMatchObject({ kind: 'weekly', time: '09:00' })
    const earlier = setScheduleTime(weekly.state, '07:30', ctx(now)).state
    const back = chooseScheduleSegment(earlier, 'once', ctx(now), true)
    expect(back.state.draft).toMatchObject({ at: '2026-12-21T16:15' })
    const daily = chooseScheduleSegment(back.state, 'daily', ctx(now), true)
    expect(daily.state.draft).toMatchObject({ kind: 'weekly', time: '07:30' })
  })

  it('leaves a Once time from a draft or an existing routine as it is', () => {
    const at = Date.parse('2026-12-21T09:00:05+08:00')
    const draft: Schedule = { kind: 'once', at: '2026-12-21T09:00', timeZone: TZ }
    const restored = fresh(at, draft)
    expect(refreshSuggestedOnce(restored, ctx(at))).toBeNull()
    const weekly = chooseScheduleSegment(restored, 'weekly', ctx(at), true)
    const back = chooseScheduleSegment(weekly.state, 'once', ctx(at), true)
    expect(back.problem).toEqual({ reason: 'past', field: 'time' })

    const saved = { ...DEFAULT_SCHEDULE, timeZone: TZ }
    const editing = createScheduleEditorState({
      schedule: saved,
      saved,
      clockNow: at,
      systemZone: TZ,
    })
    const once = chooseScheduleSegment(
      editing,
      'once',
      { saved, liveNow: at, systemZone: TZ },
      true,
    )
    expect(once.problem).toEqual({ reason: 'past', field: 'time' })
  })
})
