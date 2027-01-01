import { useState, type ReactNode } from 'react'
import {
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  CancelCircleIcon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  LinkSquare02Icon,
  MinusSignCircleIcon,
  PauseCircleIcon,
  RefreshIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import type { ReferenceCheck, ReferenceCheckPhase, ReferencePullChecks } from '@shared/git-thread'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { openSessionLink } from '@renderer/features/session/open-link'
import { Glyph } from '@renderer/features/shell/glyph'
import { compactDuration, shortDuration } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { loadPullPart } from '@renderer/stores/reference-threads'
import { GitSection } from '../parts/bar'
import { GitRowMain } from '../parts/list'
import { gitRowsGlide, moveInGitList } from '../parts/list-rows'
import {
  checksHeadline,
  checksIncomplete,
  checksPhaseOf,
  checksUnfinished,
  usePullPart,
} from './reference-pull-data'
import { PullPartFailed } from './reference-pull-failed'

const OPEN_GROUPS: readonly ReferenceCheckPhase[] = ['failed', 'approval', 'running', 'queued']

/** What a group or a check of each phase shows. */
const PHASE_MARK: Record<ReferenceCheckPhase, { icon: IconSvgElement; tone: string }> = {
  failed: { icon: CancelCircleIcon, tone: 'text-danger' },
  approval: { icon: PauseCircleIcon, tone: 'text-warning' },
  running: { icon: RefreshIcon, tone: 'text-warning' },
  queued: { icon: Clock01Icon, tone: 'text-tertiary' },
  passed: { icon: CheckmarkCircle02Icon, tone: 'text-success' },
  skipped: { icon: MinusSignCircleIcon, tone: 'text-tertiary' },
}

/** The icon of the checks' sum. */
export function ChecksMark({ checks, size = 16 }: { checks: ReferencePullChecks; size?: number }) {
  const phase = checksPhaseOf(checks)
  // Short of every workflow run, a sum that would pass, or show none, is only unknown.
  if (checksIncomplete(checks) && (phase === 'passed' || phase === 'skipped')) {
    return <Glyph icon={AlertCircleIcon} size={size} className="shrink-0 text-tertiary" />
  }
  return <PhaseIcon phase={phase} size={size} />
}

function PhaseIcon({ phase, size = 16 }: { phase: ReferenceCheckPhase; size?: number }) {
  const mark = PHASE_MARK[phase]
  if (phase === 'running') {
    return (
      <span className="inline-flex size-4 shrink-0 items-center justify-center">
        <Glyph
          icon={mark.icon}
          size={size - 1}
          className={cn('shrink-0 animate-spin motion-reduce:animate-none', mark.tone)}
        />
      </span>
    )
  }
  return <Glyph icon={mark.icon} size={size} className={cn('shrink-0', mark.tone)} />
}

/**
 * The checks of a pull request's latest commit and the workflow runs still waiting on it, grouped
 * by where they stand. Each opens its page on GitHub.
 */
export function ReferenceChecks({
  hostId,
  url,
}: {
  hostId: string | null
  /** The pull request's address, as its conversation gave it. */
  url: string
}) {
  const { t } = useTranslation('git')
  const part = usePullPart(hostId, url, 'checks')
  const data = part?.data ?? null
  const [doneChosen, setDoneChosen] = useState<boolean | null>(null)

  const checksUrl = `${url}/checks`
  // A check's page opens in the browser, with no session's agent named as its author.
  const open = (target: string | null) =>
    openSessionLink(target ?? checksUrl, null, { destination: 'browser' })

  if (!data) {
    if (part?.error) {
      return (
        <PullPartFailed
          title={t('thread.checks.failed')}
          error={part.error}
          busy={part.loading}
          onRetry={() => void loadPullPart(hostId, url, 'checks', true)}
          onOpen={() => open(null)}
        />
      )
    }
    return (
      <div className="flex flex-col gap-2.5" aria-busy>
        <Skeleton className="h-4 w-2/5" />
        <Skeleton className="h-4 w-3/5" />
        <Skeleton className="h-4 w-1/2" />
      </div>
    )
  }

  const tags = runTags(data.runs, t)
  const groups = new Map<ReferenceCheckPhase, ReferenceCheck[]>()
  for (const run of data.runs) groups.set(run.phase, [...(groups.get(run.phase) ?? []), run])
  const done = [...(groups.get('passed') ?? []), ...(groups.get('skipped') ?? [])]
  // Finished checks fold under the ones that need a look, and open when nothing else is left.
  const doneOpen = doneChosen ?? !OPEN_GROUPS.some((phase) => groups.get(phase)?.length)

  return (
    <div className="flex flex-col gap-2">
      <div className="flex min-h-7 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-tertiary">
        <ChecksMark checks={data} size={15} />
        <span className="font-medium text-secondary">{checksHeadline(data, t)}</span>
        {data.runs.length > 0 && (
          <span className="tabular-nums">
            {t('thread.checks.total', { count: data.runs.length })}
          </span>
        )}
        {checksUnfinished(data) && (
          <span className="ms-auto inline-flex items-center gap-1.5">
            <span aria-hidden className="kg-ref-live size-1.5 rounded-full bg-warning" />
            {t('thread.checks.live')}
          </span>
        )}
      </div>
      {part?.error && (
        <p role="alert" className="text-small break-words text-warning">
          {t('thread.refreshFailed', { error: part.error.message })}
        </p>
      )}
      {data.runs.length === 0 ? (
        <p className="py-6 text-center text-small text-tertiary">
          {checksIncomplete(data) ? t('thread.checks.incomplete') : t('thread.checks.none')}
        </p>
      ) : (
        <div ref={gitRowsGlide} className="kg-list -mx-1.5" onKeyDown={moveInGitList}>
          {OPEN_GROUPS.map((phase) => {
            const runs = groups.get(phase)
            if (!runs?.length) return null
            return (
              <Group key={phase} title={t(`thread.checks.group.${phase}`)} count={runs.length}>
                {phase === 'approval' && (
                  <p className="px-2 pb-1 text-small text-tertiary">
                    {t('thread.checks.approvalHint')}
                  </p>
                )}
                {runs.map((run, i) => (
                  <CheckRow
                    key={`${phase}:${run.url ?? ''}:${run.runId ?? ''}:${i}`}
                    run={run}
                    tag={tags.get(run) ?? null}
                    onOpen={open}
                  />
                ))}
              </Group>
            )
          })}
          {done.length > 0 && (
            <>
              <div className="kg-row">
                <GitRowMain aria-expanded={doneOpen} onClick={() => setDoneChosen(!doneOpen)}>
                  <Glyph
                    icon={doneOpen ? ArrowDown01Icon : ArrowRight01Icon}
                    size={12}
                    className="shrink-0 text-placeholder"
                  />
                  <span className="min-w-0 flex-1 truncate text-small font-medium text-secondary">
                    {groups.get('skipped')?.length
                      ? t('thread.checks.group.done')
                      : t('thread.checks.group.passed')}
                  </span>
                  <span className="shrink-0 text-small text-tertiary tabular">{done.length}</span>
                </GitRowMain>
              </div>
              {doneOpen &&
                done.map((run, i) => (
                  <CheckRow
                    key={`done:${run.url ?? ''}:${run.runId ?? ''}:${i}`}
                    run={run}
                    tag={tags.get(run) ?? null}
                    onOpen={open}
                  />
                ))}
            </>
          )}
        </div>
      )}
      {(data.truncated || data.workflowsUnread || data.workflowsTruncated) && (
        <div className="flex flex-col items-start gap-1 text-small text-tertiary">
          {data.truncated && <span>{t('thread.checks.more')}</span>}
          {data.workflowsUnread && <span>{t('thread.checks.runsUnread')}</span>}
          {data.workflowsTruncated && <span>{t('thread.checks.runsMore')}</span>}
          <button
            type="button"
            onClick={() => open(null)}
            className="inline-flex items-center gap-1 rounded-sm text-link underline-offset-2 focus-ring hover:underline"
          >
            {t('thread.openOnGitHub')}
            <Glyph icon={LinkSquare02Icon} size={12} />
          </button>
        </div>
      )}
    </div>
  )
}

function Group({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  return (
    <section className="mb-1.5 flex flex-col">
      <GitSection>
        <span>{title}</span>
        <span className="font-medium text-tertiary tabular">{count}</span>
      </GitSection>
      {children}
    </section>
  )
}

/** A check's name as its row shows it: its workflow's before its job's, unless they are one. */
function shownName(run: ReferenceCheck): string {
  const workflow = run.workflow && run.workflow !== run.name ? run.workflow : null
  return workflow ? `${workflow} / ${run.name}` : run.name
}

/**
 * What tells apart checks that would read the same, such as one workflow's jobs run for a push and
 * for the pull request: the run's event and number, else its id, else when it started. Checks whose
 * names are their own get none.
 */
function runTags(
  runs: readonly ReferenceCheck[],
  t: TFunction<'git'>,
): Map<ReferenceCheck, string> {
  const named = new Map<string, number>()
  for (const run of runs) named.set(shownName(run), (named.get(shownName(run)) ?? 0) + 1)
  const tags = new Map<ReferenceCheck, string>()
  for (const run of runs) {
    if ((named.get(shownName(run)) ?? 0) < 2) continue
    const parts: string[] = []
    if (run.event) parts.push(run.event)
    if (run.runNumber !== undefined) parts.push(`#${run.runNumber}`)
    else if (run.runId !== undefined) parts.push(t('thread.checks.runId', { id: run.runId }))
    else if (run.startedAt !== null) {
      parts.push(new Date(run.startedAt).toLocaleTimeString([], { timeStyle: 'short' }))
    }
    if (parts.length > 0) tags.set(run, parts.join(' · '))
  }
  return tags
}

function CheckRow({
  run,
  tag,
  onOpen,
}: {
  run: ReferenceCheck
  /** What tells it apart from a check of the same name, when there is one. */
  tag: string | null
  onOpen: (url: string | null) => void
}) {
  const quiet = run.phase === 'passed' || run.phase === 'skipped'
  // A workflow's name before its job's, as GitHub writes a check, unless they are one.
  const workflow = run.workflow && run.workflow !== run.name ? run.workflow : null
  const full = tag ? `${shownName(run)} · ${tag}` : shownName(run)
  return (
    <>
      <div className="kg-row">
        <GitRowMain onClick={() => onOpen(run.url)} title={full}>
          <PhaseIcon phase={run.phase} size={quiet ? 14 : 16} />
          <span
            className={cn(
              'min-w-0 flex-1 truncate',
              quiet ? 'text-small text-secondary' : 'text-ui text-primary',
            )}
          >
            {workflow && <span className="text-tertiary">{workflow} / </span>}
            {run.name}
            {tag && <span className="text-tertiary"> · {tag}</span>}
          </span>
          <CheckState run={run} />
        </GitRowMain>
      </div>
      {run.phase === 'failed' && run.summary && <pre className="kg-pr-err">{run.summary}</pre>}
    </>
  )
}

/** What a check's row says at its end: how it stands, or how long it ran. */
function CheckState({ run }: { run: ReferenceCheck }) {
  const { t } = useTranslation('git')
  const now = useNow()
  let text: string | null = null
  if (run.phase === 'approval') text = t('thread.checks.status.approval')
  else if (run.phase === 'queued') text = t('thread.checks.status.queued')
  else if (run.phase === 'skipped') text = t('thread.checks.status.skipped')
  else if (run.phase === 'running') {
    text =
      run.startedAt !== null
        ? compactDuration(now - run.startedAt) || t('thread.checks.status.running')
        : t('thread.checks.status.running')
  } else if (run.startedAt !== null && run.completedAt !== null) {
    text = shortDuration(run.completedAt - run.startedAt)
  }
  if (!text) return null
  return (
    <span
      className={cn(
        'shrink-0 text-caption tabular',
        run.phase === 'approval' ? 'text-warning' : 'text-tertiary',
      )}
    >
      {text}
    </span>
  )
}
