// A routine's schedule as a card of rows: the kind and its fields, the runs ahead, and what is
// wrong with it.

import { useEffect, useRef, useState } from 'react'
import {
  Alert02Icon,
  ArrowDown01Icon,
  Calendar03Icon,
  InformationCircleIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { enUS, zhCN } from 'react-day-picker/locale'
import {
  SCHEDULE_SEGMENTS,
  blurScheduleEveryFromText,
  chooseScheduleSegment,
  createScheduleEditorState,
  editorEditTimeZone,
  editorEffectiveTimeZone,
  editorNow,
  localClockOfInstant,
  localDateOfInstant,
  localDateTimeInstant,
  nextWholeHour,
  revalidateScheduleEditor,
  schedulesEqual,
  setScheduleCronExpression,
  setScheduleDate,
  setScheduleEveryFromText,
  setScheduleEveryMinutes,
  setScheduleTime,
  syncExternalSchedule,
  syncScheduleEditorClock,
  toggleScheduleWeekday,
  validateScheduleEditor,
  type ScheduleEditorContext,
  type ScheduleEditorState,
  type ScheduleEditorTransition,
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
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  const field = t(`schedule.field.${problem.field}`)
  switch (problem.reason) {
    case 'format':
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
  if (current !== editor) setEditor(current)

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

  const clockRow = (
    <Row title={t('schedule.time')}>
      <ClockField
        value={current.time}
        label={t('schedule.time')}
        onChange={(next) => apply((context) => setScheduleTime(current, next, context))}
      />
    </Row>
  )

  return (
    <div className="ui-sg-card">
      <Row title={t('schedule.runs')}>
        <SegmentedControl
          size="lg"
          variant="tray"
          aria-label={t('routine.schedule')}
          value={segment}
          onChange={(next) => apply((context) => chooseScheduleSegment(current, next, context))}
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
          <Row title={t('schedule.countedFrom')}>
            <ClockField
              value={
                current.fromText ?? localClockOfInstant(current.from ?? nextWholeHour(effectiveNow))
              }
              label={t('schedule.countedFrom')}
              onChange={(text) =>
                apply((context) => setScheduleEveryFromText(current, text, context))
              }
              onBlur={() =>
                setEditor((prev) =>
                  blurScheduleEveryFromText(prev, {
                    saved,
                    ...(timeZone ? { hostTimeZone: timeZone } : {}),
                  }),
                )
              }
            />
          </Row>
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
            {problemText(problem, translate)}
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

/** A time of day, typed. */
function ClockField({
  value,
  label,
  onChange,
  onBlur,
}: {
  value: string
  label: string
  onChange: (value: string) => void
  onBlur?: () => void
}) {
  return (
    <SheetInput
      type="time"
      className="k-time"
      value={value}
      aria-label={label}
      onChange={(event) => onChange(event.target.value)}
      onBlur={onBlur}
    />
  )
}

/** A cron expression's fields as typed; none for a macro such as @daily. */
function cronTokens(expression: string): string[] | null {
  const text = expression.trim()
  if (text.startsWith('@')) return null
  return text === '' ? [] : text.split(/\s+/)
}
