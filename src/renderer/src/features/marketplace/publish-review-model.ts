// What the review page works out from a check: the rows of its Checks list, and the text an
// agent is asked to fix problems with.

import type { TFunction } from 'i18next'
import type { MarketProblem, MarketProblemCheck } from '@shared/market-publish'
import type { MarketPublishAsk } from '@shared/thread'
import { workflowParallelMinKettuVersion } from '@shared/workflow'
import { bytes } from '@renderer/lib/format'

/** A row's state: passed, failed, something to know (not a failure), or still to come. */
export type CheckState = 'ok' | 'bad' | 'info' | 'wait'

export interface CheckRow {
  id: MarketProblemCheck | 'runs' | 'minKettu' | 'scan' | 'other'
  state: CheckState
  title: string
  /** What it says: why it failed, or what it found. */
  lines: string[]
  /** The lines are code, such as the commands an install runs. */
  mono?: boolean
}

/** A problem as one line: the file it is in, then what is wrong. */
export function problemLine(problem: MarketProblem): string {
  return `${problem.path ? `${problem.path}: ` : ''}${problem.text ?? problem.message}`
}

/**
 * The checks of a version as rows: the manifest, secrets, file paths, what an install runs, the
 * limits and the safety scan that runs on publish. A problem goes to the row of its check, one
 * the host did not file anywhere to a row of its own, and the rows that failed come first.
 */
export function checkRows(
  ask: MarketPublishAsk,
  problems: readonly MarketProblem[],
  t: TFunction<'marketplace'>,
): CheckRow[] {
  const of = (check: MarketProblemCheck): string[] =>
    problems.filter((problem) => problem.check === check).map(problemLine)
  const unfiled = problems.filter((problem) => !problem.check).map(problemLine)
  const rows: CheckRow[] = []

  const row = (id: MarketProblemCheck, title: string, passed: string[]): void => {
    const failed = of(id)
    rows.push(
      failed.length > 0
        ? { id, state: 'bad', title, lines: failed }
        : { id, state: 'ok', title, lines: passed },
    )
  }
  row('manifest', ask.manifest ?? t('publishFlow.review.check.manifest'), [
    t('publishFlow.review.check.manifestOk'),
  ])
  row('secrets', t('publishFlow.review.check.secrets'), [
    t('publishFlow.review.check.secretsOk', { count: ask.files.length }),
  ])
  row('paths', t('publishFlow.review.check.paths'), [t('publishFlow.review.check.pathsOk')])

  const script = ask.plugin?.script ? [ask.plugin.script.entry] : []
  const runs = [...ask.runs, ...script]
  rows.push(
    runs.length === 0
      ? { id: 'runs', state: 'ok', title: t('publishFlow.review.check.runsNothing'), lines: [] }
      : {
          id: 'runs',
          state: 'info',
          title: t('publishFlow.review.check.runs'),
          lines: runs,
          mono: true,
        },
  )

  row('limits', t('publishFlow.review.check.limits'), [
    t('publishFlow.review.check.limitsOk', { count: ask.files.length, size: bytes(ask.bytes) }),
  ])
  const minKettu = ask.minKettuVersion ?? workflowParallelMinKettuVersion(ask.workflow)
  if (minKettu) {
    rows.push({
      id: 'minKettu',
      state: 'info',
      title: t('publishFlow.review.check.minKettu', { version: minKettu }),
      lines: [t('publishFlow.review.check.minKettuWorkflowParallel', { version: minKettu })],
    })
  }
  if (unfiled.length > 0) {
    rows.push({
      id: 'other',
      state: 'bad',
      title: t('publishFlow.review.check.other'),
      lines: unfiled,
    })
  }
  rows.push({
    id: 'scan',
    state: 'wait',
    title: t('publishFlow.review.check.scan'),
    lines: [t('publishFlow.review.check.scanWait')],
  })
  return [...rows.filter((r) => r.state === 'bad'), ...rows.filter((r) => r.state !== 'bad')]
}

/** How many checks failed. */
export function failedCount(rows: readonly CheckRow[]): number {
  return rows.filter((row) => row.state === 'bad').length
}
