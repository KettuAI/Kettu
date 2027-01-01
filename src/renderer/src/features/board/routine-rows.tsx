// The board's Routines card: the Routines whose runs come into this session as new turns, each
// with its schedule and next run, and its edit, run-now and on/off controls in reach.

import { memo, useState } from 'react'
import { Loading03Icon, PencilEdit02Icon, PlayIcon, RepeatIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BoardStatusTone } from '@shared/board'
import type { RoutineView } from '@shared/routines'
import { Switch } from '@renderer/components/ui/switch'
import { routineState, runDay, scheduleWords } from '@renderer/features/routines/model'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { errorMessage } from '@renderer/lib/host'
import { useRoutinesStore } from '@renderer/stores/routines'
import { openRoutine } from '@renderer/stores/view'
import { StatusRow } from './status-row'
import './routine-rows.css'

type RoutineLabel = {
  key: 'lost' | 'running' | 'waiting' | 'queued' | 'done' | 'paused' | 'off'
  tone: BoardStatusTone
}

/** What the row's right-hand label says of the Routine, when anything needs saying. */
function labelOf(routine: RoutineView): RoutineLabel | null {
  if (routine.targetLost) return { key: 'lost', tone: 'danger' }
  const state = routineState(routine)
  if (state.kind === 'running') return { key: 'running', tone: 'info' }
  if (state.kind === 'waiting') return { key: 'waiting', tone: 'reject' }
  if (state.kind === 'queued') return { key: 'queued', tone: 'draft' }
  // The words the Routines page uses: a one-off that ran is done, not turned off.
  if (state.kind === 'done') return { key: 'done', tone: 'draft' }
  if (state.kind === 'paused') return { key: 'paused', tone: 'warn' }
  if (state.kind === 'off' || !routine.enabled) return { key: 'off', tone: 'draft' }
  return null
}

/** Its schedule, and when it is on, its next run: "Every day at 9:00 AM · Tomorrow, 9:00 AM". */
function whenOf(routine: RoutineView): string {
  const schedule = scheduleWords(routine.trigger.schedule)
  const next = routine.enabled && !routine.targetLost ? routine.nextRunAt : null
  // A one-off schedule already names its day and time.
  if (next === null || routine.trigger.schedule.kind === 'once') return schedule
  return `${schedule} · ${runDay(next)}`
}

export const BoundRoutineRow = memo(function BoundRoutineRow({
  routine,
}: {
  routine: RoutineView
}) {
  const { t } = useTranslation('board')
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const label = labelOf(routine)
  const name = routine.name
  const busy = starting || routine.activeRun !== null
  const lost = routine.targetLost !== undefined

  const runNow = () => {
    if (busy || lost) return
    setError(null)
    setStarting(true)
    useRoutinesStore
      .getState()
      .runNow(routine.id)
      .catch((failure: unknown) => setError(errorMessage(failure)))
      .finally(() => setStarting(false))
  }
  const toggle = (enabled: boolean) => {
    setError(null)
    useRoutinesStore
      .getState()
      .update(routine.id, { enabled })
      .catch((failure: unknown) => setError(errorMessage(failure)))
  }
  const runLabel = busy ? t('routines.runningTitle', { name }) : t('routines.run', { name })

  return (
    <div className="kb-item kb-routine" data-board-item={routine.id}>
      <StatusRow
        hitTarget={
          <button
            type="button"
            className="kb-hit"
            aria-label={t('routines.edit', { name })}
            onClick={() => openRoutine(routine.id)}
          />
        }
        icon={<PaneIcon icon={RepeatIcon} size={13} />}
        iconTone={
          label?.tone === 'danger' ? 'danger' : label?.key === 'running' ? 'info' : 'neutral'
        }
        badgeDot={label?.key === 'waiting'}
        title={name}
        label={label ? t(`routines.${label.key}`) : undefined}
        labelTone={label?.tone}
        subtitle={<span className="kb-sub-seg kb-sub-seg--flex">{whenOf(routine)}</span>}
        trailing={
          <>
            <button
              type="button"
              className="kb-routine__btn"
              aria-label={t('routines.edit', { name })}
              title={t('routines.edit', { name })}
              onClick={() => openRoutine(routine.id)}
            >
              <PaneIcon icon={PencilEdit02Icon} size={13} />
            </button>
            <button
              type="button"
              className="kb-routine__btn"
              aria-label={runLabel}
              title={runLabel}
              aria-busy={busy || undefined}
              disabled={busy || lost}
              onClick={runNow}
            >
              <PaneIcon
                icon={busy ? Loading03Icon : PlayIcon}
                size={13}
                spin={busy ? 'animate-spin motion-reduce:animate-none' : undefined}
              />
            </button>
            <Switch
              size="sm"
              className="kb-routine__switch"
              checked={routine.enabled}
              aria-label={t(routine.enabled ? 'routines.switchOff' : 'routines.switchOn', { name })}
              onCheckedChange={toggle}
            />
          </>
        }
      />
      {error && (
        <p role="alert" className="kb-item__error">
          {error}
        </p>
      )}
    </div>
  )
})
