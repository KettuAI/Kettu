// A routine's schedule as a card of rows: the kind and its fields, the runs ahead, and what is
// wrong with it.

import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import {
  Alert02Icon,
  ArrowDown01Icon,
  Calendar03Icon,
  Clock01Icon,
  InformationCircleIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { enUS, zhCN } from 'react-day-picker/locale'
import { parseClockInput } from '@shared/clock-input'
import {
  SCHEDULE_SEGMENTS,
  cancelScheduleClockText,
  chooseScheduleSegment,
  refreshSuggestedOnce,
  commitScheduleClockText,
  committedScheduleClock,
  createScheduleEditorState,
  displayedScheduleClock,
  editScheduleClockText,
  editorEditTimeZone,
  editorEffectiveTimeZone,
  editorNow,
  localDateOfInstant,
  localDateTimeInstant,
  revalidateScheduleEditor,
  schedulesEqual,
  setScheduleCronExpression,
  setScheduleDate,
  setScheduleEveryMinutes,
  syncExternalSchedule,
  syncScheduleEditorClock,
  toggleScheduleWeekday,
  validateScheduleEditor,
  type ScheduleEditorContext,
  type ScheduleEditorState,
  type ScheduleEditorTransition,
  type ScheduleSegment,
} from '@shared/routine-schedule-editor'
import { localDateString, nextRuns, resolveOnceAt, type ScheduleProblem } from '@shared/schedule'
import type { Schedule } from '@shared/routines'
import { Icon } from '@renderer/components/affect/app-shell'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { Calendar } from '@renderer/components/ui/calendar'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { SheetInput } from '@renderer/components/ui/themed-field'
import { currentLocale } from '@renderer/lib/i18n'
import { useNow } from '@renderer/lib/use-now'
import { Row, Select } from './kit'
import {
  CRON_FIELDS,
  clockTime,
  cronFieldAt,
  dayDate,
  everyChoices,
  minutesLabel,
  previewTime,
  scheduleWords,
} from './model'

/** The week as the days row lists it, from Monday. */
const WEEK = [1, 2, 3, 4, 5, 6, 0]

function weekdayName(day: number, width: 'short' | 'long'): string {
  const sunday = new Date(2024, 0, 7 + day)
  return new Intl.DateTimeFormat(currentLocale(), { weekday: width }).format(sunday)
}

function problemKey(problem: ScheduleProblem | null): string {
  return problem ? JSON.stringify(problem) : ''
}

function problemText(
  problem: ScheduleProblem,
  segment: ScheduleSegment,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  const field =
    problem.field === 'time' && segment === 'every'
      ? t('schedule.countedFrom')
      : t(`schedule.field.${problem.field}`)
  switch (problem.reason) {
    case 'format':
      if (problem.field === 'time' && problem.detail === 'use HH:mm') {
        return t('schedule.problem.timeFormat', { field })
      }
      return t('schedule.problem.format', { field, detail: problem.detail })
    case 'range':
      return t('schedule.problem.range', {
        field,
        detail: problem.detail,
        min: problem.min,
        max: problem.max,
      })
    case 'past':
      return t('schedule.problem.past', { field })
    case 'never':
      return t('schedule.problem.never', { field })
    case 'frequent':
      return t('schedule.problem.frequent', { field })
    case 'empty':
      return t('schedule.problem.empty', { field })
  }
}

/**
 * The schedule of a routine, edited in place. A valid change is saved at once; an invalid one is
 * kept here, said to be unsaved, and `saved` still runs.
 */
export function ScheduleField({
  schedule,
  saved,
  done = false,
  timeZone,
  validatedAt,
  onSchedule,
  onProblem,
}: {
  schedule: Schedule
  /** The last saved schedule, for the note under an invalid change; null on a new routine. */
  saved: Schedule | null
  /** A one-time routine that has run: its past time says when it ran, not what is wrong. */
  done?: boolean
  /** Host fallback IANA time zone for existing legacy schedules that store none. */
  timeZone?: string
  /** Optional wall-clock instant pushed by the parent to re-validate immediately (e.g. on submit). */
  validatedAt?: number
  onSchedule: (schedule: Schedule) => void
  onProblem?: (problem: ScheduleProblem | null) => void
}) {
  const { t } = useTranslation('routines')
  const now = useNow()
  const [editor, setEditor] = useState<ScheduleEditorState>(() =>
    createScheduleEditorState({
      schedule,
      saved,
      ...(timeZone ? { hostTimeZone: timeZone } : {}),
      clockNow: now,
      liveNow: Date.now(),
    }),
  )
  const [prevValidatedAt, setPrevValidatedAt] = useState<number | undefined>(validatedAt)
  const [caretField, setCaretField] = useState<number | null>(null)
  const [picking, setPicking] = useState(false)
  const [moved, setMoved] = useState<Schedule | null>(null)
  const sentMove = useRef<Schedule | null>(null)
  const report = useRef(onProblem)
  const lastReported = useRef<string | null>(null)

  let current = editor
  const afterClock = syncScheduleEditorClock(current, now)
  if (afterClock !== current) current = afterClock
  if (validatedAt !== prevValidatedAt) {
    setPrevValidatedAt(validatedAt)
    if (validatedAt !== undefined) {
      current = revalidateScheduleEditor(current, validatedAt)
    }
  }
  const afterExternal = syncExternalSchedule(current, schedule, {
    saved,
    ...(timeZone ? { hostTimeZone: timeZone } : {}),
  })
  if (afterExternal !== current) current = afterExternal
  // A suggested Once time about to pass moves on; the form hears of it once this render commits.
  const refreshed = refreshSuggestedOnce(current, {
    saved,
    ...(timeZone ? { hostTimeZone: timeZone } : {}),
  })
  if (refreshed) {
    current = refreshed.state
    if (refreshed.emitSchedule) setMoved(refreshed.emitSchedule)
  }
  if (current !== editor) setEditor(current)
  useEffect(() => {
    if (!moved || sentMove.current === moved) return
    sentMove.current = moved
    onSchedule(moved)
  }, [moved, onSchedule])

  const effectiveNow = editorNow(current)
  const effectiveTimeZone = editorEffectiveTimeZone(current, saved, timeZone)
  const editTimeZone = editorEditTimeZone(current, saved, timeZone)
  const problem = validateScheduleEditor(current, saved, timeZone)
  const ran = done && current.draft.kind === 'once' && schedulesEqual(current.draft, saved)

  useEffect(() => {
    report.current = onProblem
  }, [onProblem])

  useEffect(() => {
    const key = problemKey(problem)
    if (lastReported.current === key) return
    lastReported.current = key
    report.current?.(problem)
  }, [problem])

  const apply = (run: (context: ScheduleEditorContext) => ScheduleEditorTransition | null) => {
    const transition = run({
      saved,
      ...(timeZone ? { hostTimeZone: timeZone } : {}),
    })
    if (!transition) return
    setEditor(transition.state)
    const key = problemKey(transition.problem)
    if (lastReported.current !== key) {
      lastReported.current = key
      report.current?.(transition.problem)
    }
    if (transition.emitSchedule !== null) {
      onSchedule(transition.emitSchedule)
    }
  }

  const trackCaret = (input: HTMLInputElement) => {
    setCaretField(cronFieldAt(input.value, input.selectionStart ?? input.value.length))
  }

  const preview = problem
    ? []
    : nextRuns(current.draft, effectiveNow, {
        count: current.draft.kind === 'once' ? 1 : 3,
        timeZone: effectiveTimeZone,
      })
  const segment = current.segment
  const translate = t as unknown as (
    key: string,
    params?: Record<string, string | number>,
  ) => string
  const today = localDateTimeInstant(localDateString(effectiveNow, editTimeZone))
  const onceAt =
    current.draft.kind === 'once' ? resolveOnceAt(current.draft, effectiveTimeZone) : null
  const tokens = segment === 'cron' ? cronTokens(current.expression) : null
  const badField =
    problem && segment === 'cron' ? CRON_FIELDS.findIndex((field) => field === problem.field) : -1

  const clockValue = displayedScheduleClock(current, effectiveNow)
  const committedClock = committedScheduleClock(current, effectiveNow)
  const clockInvalid = current.clockInvalid || (problem?.field === 'time' && !ran)

  const renderClockField = (label: string) => (
    <ClockField
      value={clockValue}
      committedValue={committedClock}
      label={label}
      invalid={clockInvalid}
      onChange={(next) => apply((context) => editScheduleClockText(current, next, context))}
      onCommit={(next) => apply((context) => commitScheduleClockText(current, next, context))}
      onCancel={() => apply((context) => cancelScheduleClockText(current, context))}
    />
  )

  const clockRow = <Row title={t('schedule.time')}>{renderClockField(t('schedule.time'))}</Row>

  return (
    <div className="ui-sg-card">
      <Row title={t('schedule.runs')}>
        <SegmentedControl
          size="lg"
          variant="tray"
          aria-label={t('routine.schedule')}
          value={segment}
          onChange={(next) =>
            apply((context) => chooseScheduleSegment(current, next, context, true))
          }
          options={SCHEDULE_SEGMENTS.map((value) => ({
            value,
            label: t(`schedule.kind.${value}`),
          }))}
        />
      </Row>
      {segment === 'once' && (
        <>
          <Row title={t('schedule.date')}>
            <Popover open={picking} onOpenChange={setPicking}>
              <PopoverTrigger
                render={
                  <button
                    type="button"
                    className="ui-ss-select ui-spf-lang k-select"
                    aria-label={t('schedule.date')}
                  />
                }
              >
                <Icon icon={Calendar03Icon} size={14} />
                <span className="k-num">
                  {dayDate(localDateTimeInstant(current.date), effectiveNow)}
                </span>
                <Icon icon={ArrowDown01Icon} size={14} />
              </PopoverTrigger>
              <PopoverContent align="end" className="w-auto p-0">
                <Calendar
                  mode="single"
                  required
                  selected={new Date(localDateTimeInstant(current.date))}
                  defaultMonth={new Date(localDateTimeInstant(current.date))}
                  disabled={{ before: new Date(today) }}
                  locale={currentLocale() === 'zh-CN' ? zhCN : enUS}
                  onSelect={(day: Date) => {
                    const next = localDateOfInstant(day.getTime())
                    setPicking(false)
                    apply((context) => setScheduleDate(current, next, context))
                  }}
                />
              </PopoverContent>
            </Popover>
          </Row>
          {clockRow}
        </>
      )}
      {segment === 'every' && (
        <>
          <Row title={t('schedule.everyValue')}>
            <Select
              label={t('schedule.everyValue')}
              value={String(current.minutes)}
              options={everyChoices(current.minutes).map((choice) => ({
                value: String(choice),
                label: minutesLabel(choice),
              }))}
              onChange={(value) =>
                apply((context) => setScheduleEveryMinutes(current, Number(value), context))
              }
            />
          </Row>
          <Row title={t('schedule.countedFrom')}>{renderClockField(t('schedule.countedFrom'))}</Row>
        </>
      )}
      {segment === 'daily' && clockRow}
      {segment === 'weekly' && (
        <>
          <Row title={t('schedule.days')}>
            <span className="k-days" role="group" aria-label={t('schedule.days')}>
              {WEEK.map((day) => (
                <button
                  key={day}
                  type="button"
                  aria-pressed={current.days.includes(day)}
                  aria-label={weekdayName(day, 'long')}
                  onClick={() => apply((context) => toggleScheduleWeekday(current, day, context))}
                >
                  {weekdayName(day, 'short').slice(0, 2)}
                </button>
              ))}
            </span>
          </Row>
          {clockRow}
        </>
      )}
      {segment === 'cron' && (
        <div className="ui-sg-row k-cron">
          <span className="ui-sg-label">
            <b>{t('schedule.expression')}</b>
            <small>{t('schedule.cronNote')}</small>
          </span>
          <span className="k-cron__field">
            <SheetInput
              className="k-mono"
              value={current.expression}
              aria-label={t('schedule.expression')}
              aria-invalid={!!problem || undefined}
              placeholder={t('schedule.expressionHint')}
              spellCheck={false}
              onChange={(event) => {
                trackCaret(event.target)
                apply((context) => setScheduleCronExpression(current, event.target.value, context))
              }}
              onSelect={(event) => trackCaret(event.currentTarget)}
              onFocus={(event) => trackCaret(event.currentTarget)}
              onBlur={() => setCaretField(null)}
            />
            {tokens && (
              // Each field's text over its name, as the expression gives them.
              <span aria-hidden className="k-cron__parts">
                {CRON_FIELDS.map((field, index) => (
                  <span
                    key={field}
                    data-at={index === caretField || undefined}
                    data-bad={index === badField || undefined}
                  >
                    <b className="k-mono">{tokens[index] ?? '–'}</b>
                    {t(`schedule.field.${field}`)}
                  </span>
                ))}
              </span>
            )}
            {!problem && <span className="k-cron__syntax">{t('schedule.cronSyntax')}</span>}
          </span>
        </div>
      )}

      {problem && !ran ? (
        <div className="k-problem" role="alert">
          <b>
            <Icon icon={Alert02Icon} size={14} />
            {problemText(problem, segment, translate)}
          </b>
          <span>
            {saved
              ? t('schedule.unvalid', { schedule: scheduleWords(saved) })
              : t('routine.scheduleNotSaved')}
          </span>
        </div>
      ) : current.remoteConflict ? (
        <div className="k-problem" role="alert">
          <b>
            <Icon icon={Alert02Icon} size={14} />
            {t('schedule.remoteChanged')}
          </b>
          <span>
            {t('schedule.remoteChangedDetail', {
              schedule: scheduleWords(current.remoteConflict),
            })}
          </span>
        </div>
      ) : (
        <div className="ui-sg-row k-next">
          <span className="ui-sg-label">
            <b>{current.draft.kind === 'once' ? t('schedule.runsOnce') : t('schedule.nextRuns')}</b>
            <small>
              {ran && onceAt !== null
                ? t('schedule.ranOnce', {
                    date: dayDate(onceAt, effectiveNow),
                    time: clockTime(onceAt),
                  })
                : current.draft.kind === 'once'
                  ? t('schedule.onceOff')
                  : t('schedule.dstNote')}
            </small>
            {!ran &&
              preview.map((run) =>
                run.shift ? (
                  <span key={`shift-${run.at}`} className="k-next__shift">
                    <Icon icon={InformationCircleIcon} size={13} />
                    {run.shift === 'gap'
                      ? t('schedule.clockGap', { time: clockTime(run.at) })
                      : t('schedule.clockOverlap')}
                  </span>
                ) : null,
              )}
          </span>
          {!ran && (
            <span className="k-next__list">
              {preview.map((run) => (
                <span key={`${run.at}-${run.shift ?? ''}`} className="k-num">
                  {previewTime(run.at, effectiveNow)}
                </span>
              ))}
            </span>
          )}
        </div>
      )}
    </div>
  )
}

const HOURS = Array.from({ length: 24 }, (_, hour) => String(hour).padStart(2, '0'))
const MINUTES = Array.from({ length: 60 }, (_, minute) => String(minute).padStart(2, '0'))

function splitClockParts(clock: string): { hour: string; minute: string } {
  const parsed = parseClockInput(clock) ?? '09:00'
  return { hour: parsed.slice(0, 2), minute: parsed.slice(3, 5) }
}

/**
 * A 24-hour time of day: directly editable text field (accepting 8:00, 08:00, or 0800 and
 * normalizing on blur/Enter) paired with a popover picker button. Shared across Once, Every,
 * Daily, and Weekly schedules.
 */
function ClockField({
  value,
  committedValue,
  label,
  invalid,
  onChange,
  onCommit,
  onCancel,
}: {
  value: string
  committedValue: string
  label: string
  invalid: boolean
  onChange: (value: string) => void
  onCommit: (value: string) => void
  onCancel: () => void
}) {
  const { t } = useTranslation('routines')
  const [open, setOpen] = useState(false)
  // Avoid double-committing or clobbering an Escape cancel when Enter/Escape triggers blur.
  const skipBlurRef = useRef(false)
  const hourListRef = useRef<HTMLDivElement>(null)
  const minuteListRef = useRef<HTMLDivElement>(null)
  const selectedHourRef = useRef<HTMLButtonElement>(null)

  const { hour: pickedHour, minute: pickedMinute } = splitClockParts(
    parseClockInput(value) ?? committedValue,
  )

  useEffect(() => {
    if (!open) return
    const frame = requestAnimationFrame(() => {
      for (const list of [hourListRef.current, minuteListRef.current]) {
        const active = list?.querySelector<HTMLElement>('[aria-selected="true"]')
        if (!list || !active) continue
        list.scrollTop = Math.max(
          0,
          active.offsetTop - Math.round((list.clientHeight - active.offsetHeight) / 2),
        )
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [open])

  const handleColumnKeyDown = (
    column: 'hour' | 'minute',
    index: number,
    event: KeyboardEvent<HTMLButtonElement>,
  ) => {
    const items = column === 'hour' ? HOURS : MINUTES
    const ownList = column === 'hour' ? hourListRef.current : minuteListRef.current
    const otherList = column === 'hour' ? minuteListRef.current : hourListRef.current
    let targetIndex: number | null = null
    if (event.key === 'ArrowDown') targetIndex = Math.min(items.length - 1, index + 1)
    else if (event.key === 'ArrowUp') targetIndex = Math.max(0, index - 1)
    else if (event.key === 'Home') targetIndex = 0
    else if (event.key === 'End') targetIndex = items.length - 1
    else if (
      (column === 'hour' && event.key === 'ArrowRight') ||
      (column === 'minute' && event.key === 'ArrowLeft')
    ) {
      event.preventDefault()
      const focusTarget =
        otherList?.querySelector<HTMLButtonElement>('[aria-selected="true"]') ??
        otherList?.querySelector<HTMLButtonElement>('button')
      focusTarget?.focus()
      return
    }
    if (targetIndex === null || targetIndex === index) return
    event.preventDefault()
    ownList?.querySelectorAll<HTMLButtonElement>('button')[targetIndex]?.focus()
  }

  return (
    <div className="k-time-field">
      <SheetInput
        type="text"
        className="k-time"
        value={value}
        placeholder="08:00"
        aria-label={label}
        aria-invalid={invalid || undefined}
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => onChange(event.target.value)}
        onBlur={(event) => {
          if (skipBlurRef.current) {
            skipBlurRef.current = false
            return
          }
          onCommit(event.currentTarget.value)
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return
          if (event.key === 'Enter') {
            event.preventDefault()
            const raw = event.currentTarget.value
            const valid = parseClockInput(raw) !== null
            onCommit(raw)
            if (valid) {
              skipBlurRef.current = true
              event.currentTarget.blur()
            }
          } else if (event.key === 'Escape') {
            event.preventDefault()
            skipBlurRef.current = true
            onCancel()
            event.currentTarget.blur()
          }
        }}
      />
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <button
              type="button"
              className="k-time__pick"
              aria-label={t('schedule.pickTime')}
              title={t('schedule.pickTime')}
            />
          }
        >
          <Icon icon={Clock01Icon} size={15} />
        </PopoverTrigger>
        <PopoverContent
          align="end"
          initialFocus={selectedHourRef}
          className="k-time-pop w-auto p-0"
        >
          <div className="k-time-pop__cols">
            <div className="k-time-pop__col">
              <div className="k-time-pop__head" aria-hidden="true">
                {t('schedule.hours')}
              </div>
              <div
                ref={hourListRef}
                role="listbox"
                aria-label={t('schedule.hours')}
                className="k-time-pop__list"
              >
                {HOURS.map((hour, index) => {
                  const selected = hour === pickedHour
                  return (
                    <button
                      key={hour}
                      ref={selected ? selectedHourRef : undefined}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className="k-time-pop__item k-num"
                      onClick={() => onCommit(`${hour}:${pickedMinute}`)}
                      onKeyDown={(event) => handleColumnKeyDown('hour', index, event)}
                    >
                      {hour}
                    </button>
                  )
                })}
              </div>
            </div>
            <div className="k-time-pop__col">
              <div className="k-time-pop__head" aria-hidden="true">
                {t('schedule.minutes')}
              </div>
              <div
                ref={minuteListRef}
                role="listbox"
                aria-label={t('schedule.minutes')}
                className="k-time-pop__list"
              >
                {MINUTES.map((minute, index) => {
                  const selected = minute === pickedMinute
                  return (
                    <button
                      key={minute}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className="k-time-pop__item k-num"
                      onClick={() => onCommit(`${pickedHour}:${minute}`)}
                      onKeyDown={(event) => handleColumnKeyDown('minute', index, event)}
                    >
                      {minute}
                    </button>
                  )
                })}
              </div>
            </div>
          </div>
        </PopoverContent>
      </Popover>
    </div>
  )
}

/** A cron expression's fields as typed; none for a macro such as @daily. */
function cronTokens(expression: string): string[] | null {
  const text = expression.trim()
  if (text.startsWith('@')) return null
  return text === '' ? [] : text.split(/\s+/)
}
