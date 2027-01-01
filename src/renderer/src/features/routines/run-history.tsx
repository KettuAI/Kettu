// A routine's runs beside its settings, newest first under its next run: what each did, how
// long, and its session.

import { useEffect, useId, useState, type ReactNode } from 'react'
import { Alert02Icon, ArrowDown01Icon, Clock01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { runSessionOf, type RoutineView } from '@shared/routines'
import { openSessionHome } from '@renderer/features/bots/open-bot-chat'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { pageGlide } from '@renderer/lib/row-glide'
import { useNow } from '@renderer/lib/use-now'
import { useRoutinesStore } from '@renderer/stores/routines'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openSession } from '@renderer/stores/view'
import { FailedRunDetails } from './failed-run'
import { Notice } from './kit'
import {
  isFailedWithoutSession,
  runDay,
  runDelivery,
  runDuration,
  runEntries,
  runStatus,
  runSummary,
  runsHint,
  runTime,
  runTone,
  runTrigger,
  untilTime,
  type RunEntry,
} from './model'
import { RunMark } from './run-mark'

const glideRuns = pageGlide('button.k-run', '[data-active]')

/** The Runs card: its head and count, then its next run and its runs, or why there are none. */
export function RunsCard({ count, children }: { count?: number; children: ReactNode }) {
  const { t } = useTranslation('routines')
  return (
    <aside ref={glideRuns} className="ui-sg-card k-runs" aria-label={t('routine.runs')}>
      <header className="k-runs__head">
        <b>{t('routine.runs')}</b>
        <span className="ui-as-section-head__count">{count ?? 0}</span>
      </header>
      {children}
    </aside>
  )
}

/** No runs yet, and what starts the first. */
export function RunsEmpty({ hint }: { hint: string }) {
  const { t } = useTranslation('routines')
  return (
    <div className="k-runs__empty">
      <b>{t('routine.noRunsTitle')}</b>
      <span>{hint}</span>
    </div>
  )
}

/** The next run, in the card's gray line. */
function NextRun({ at, now }: { at: number; now: number }) {
  const { t } = useTranslation('routines')
  return (
    <div className="k-runs__next">
      <Icon icon={Clock01Icon} size={14} />
      <span>{t('routine.next')}</span>
      <b className="k-num">{runDay(at, now)}</b>
      <small>{untilTime(at, now)}</small>
    </div>
  )
}

/**
 * The routine's history, 50 at a time with Show more. A run with a session opens it, and a failed
 * one without a session expands in place; any other without one is not a button.
 */
export function RunHistory({ routine }: { routine: RoutineView }) {
  const { t } = useTranslation('routines')
  const state = useRoutinesStore((s) => s.runs[routine.id])
  const now = useNow()
  const [initial] = useState(() => new Set(state?.items.map((run) => run.id) ?? []))

  useEffect(() => {
    if (!useRoutinesStore.getState().runs[routine.id]) {
      void useRoutinesStore.getState().loadRuns(routine.id)
    }
  }, [routine.id])

  if (!state || (state.loading && state.items.length === 0)) {
    return (
      <RunsCard count={routine.runs}>
        {[0, 1, 2].map((i) => (
          <div key={i} aria-hidden className="k-run">
            <span className="k-run__mark">
              <span className="k-bone" style={{ width: 12, height: 12 }} />
            </span>
            <span className="k-run__body" style={{ gap: 8, paddingBlock: 4 }}>
              <span className="k-bone" style={{ width: 140 }} />
              <span className="k-bone" style={{ width: '75%', height: 8 }} />
            </span>
          </div>
        ))}
      </RunsCard>
    )
  }

  if (state.error) {
    return (
      <RunsCard count={routine.runs}>
        <div className="k-runs__error">
          <Notice
            tone="red"
            mark={<Icon icon={Alert02Icon} size={16} />}
            title={t('routine.runsFailed')}
            action={
              <Button
                size="md"
                variant="secondary"
                onClick={() => void useRoutinesStore.getState().loadRuns(routine.id)}
              >
                {t('page.retry')}
              </Button>
            }
          >
            {state.error}
          </Notice>
        </div>
      </RunsCard>
    )
  }

  if (state.items.length === 0) {
    return (
      <RunsCard>
        {routine.nextRunAt !== null && <NextRun at={routine.nextRunAt} now={now} />}
        <RunsEmpty hint={runsHint(routine, now)} />
      </RunsCard>
    )
  }

  const activeId = routine.activeRun?.id
  return (
    <RunsCard count={routine.runs}>
      {routine.nextRunAt !== null && <NextRun at={routine.nextRunAt} now={now} />}
      {runEntries(state.items).map((entry) => (
        <RunRow
          key={entry.run.id}
          routine={routine}
          entry={entry}
          now={now}
          active={entry.run.id === activeId}
          fresh={!initial.has(entry.run.id)}
        />
      ))}
      {state.older !== null && (
        <footer className="k-runs__foot">
          <span className="k-num">
            {t('routine.runsShown', { shown: state.items.length, total: routine.runs })}
          </span>
          <button
            type="button"
            className="k-rs__link"
            disabled={state.loading}
            onClick={() => void useRoutinesStore.getState().loadRuns(routine.id, true)}
          >
            {t('routine.showMore')}
          </button>
        </footer>
      )}
    </RunsCard>
  )
}

function RunRow({
  routine,
  entry,
  now,
  active,
  fresh,
}: {
  routine: RoutineView
  entry: RunEntry
  now: number
  /** The run at work or waiting, which the card shows lit. */
  active: boolean
  fresh: boolean
}) {
  const { t } = useTranslation('routines')
  const { run, skipped } = entry
  const live = useSessionsStore((s) => {
    const id = runSessionOf(run)
    return id ? s.byId[id] : undefined
  })
  const session = run.session ?? live ?? null
  const expands = isFailedWithoutSession(run, session)
  const [expanded, setExpanded] = useState(false)
  const detailsId = useId()
  const time = runTime(run, now)
  const took = runDuration(run, now)
  const delivery = runDelivery(run)
  const trigger = skipped > 1 ? t('run.skippedTimes', { count: skipped }) : runTrigger(run)

  const body = (
    <>
      <span className="k-run__mark">
        <RunMark status={run.status} />
      </span>
      <span className="k-run__body">
        <span className="k-run__top">
          <b>{time ?? runStatus(run)}</b>
          <span>
            {trigger}
            {took && ` · ${took}`}
          </span>
        </span>
        {time !== null && !(expands && expanded) && (
          <span className="k-run__line">{runSummary(run)}</span>
        )}
        {delivery && (
          <span className="k-run__line" data-delivery={run.delivery?.state}>
            {delivery}
          </span>
        )}
      </span>
      {expands && (
        <span className="k-run__chev" data-open={expanded || undefined} aria-hidden>
          <Icon icon={ArrowDown01Icon} size={14} />
        </span>
      )}
    </>
  )

  const marks = {
    'data-tone': runTone(run.status),
    'data-active': active || undefined,
    'data-fresh': fresh || undefined,
  }
  if (expands)
    return (
      <>
        <button
          type="button"
          className="k-run"
          aria-expanded={expanded}
          aria-controls={expanded ? detailsId : undefined}
          onClick={() => setExpanded(!expanded)}
          {...marks}
        >
          {body}
        </button>
        {expanded && <FailedRunDetails id={detailsId} routine={routine} run={run} now={now} />}
      </>
    )
  if (!session)
    return (
      <div className="k-run" {...marks}>
        {body}
      </div>
    )

  const open = () => {
    // A bound run's session is the user's own, which may be a Bot's chat.
    if (!run.sessionId) return openSessionHome(session)
    useSessionsStore.getState().upsert(session)
    openSession(session.id, session.projectPath)
  }
  return (
    <button type="button" className="k-run" onClick={open} {...marks}>
      {body}
    </button>
  )
}

/** A run's end, said to the page's live region while the page is shown. */
export function RunAnnouncements() {
  const { t } = useTranslation('routines')
  const ending = useRoutinesStore((s) => s.ending)
  return (
    <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
      {ending ? t('run.announce', { name: ending.name, status: runStatus(ending.run) }) : ''}
    </span>
  )
}
