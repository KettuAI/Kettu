// A workflow's file as the user looks at it: read from the host, what changed in it since it was
// approved, in steps and in words, and what is wrong with it.

import { Alert02Icon, ComputerIcon, Shield01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  stepName,
  type StepPick,
  type WireWorkflowEntry,
  type Workflow,
  type WorkflowProblem,
} from '@shared/workflow'
import { diffWorkflows } from '@shared/workflow-diff'
import { Icon } from '@renderer/components/affect/app-shell'
import { Diff } from '@renderer/features/session/markdown'
import { basename, fullTime, mediumAgo } from '@renderer/lib/format'
import { FlowChart } from './workflow-flow'

/** Why the file could not be read, with another try. */
export function UnreadFile({ error, retry }: { error: string; retry: () => void }) {
  const { t } = useTranslation(['marketplace', 'common'])
  return (
    <p className="mkt-box__error" role="alert">
      {t('workflow.file.failed', { error })}{' '}
      <button type="button" className="k-mkt-link" onClick={retry}>
        {t('common:actions.retry')}
      </button>
    </p>
  )
}

/** When a changed workflow was last approved and when its file changed. */
export function ChangedTimes({
  approvedAt,
  changedAt,
}: {
  approvedAt: number | null
  changedAt: number | null
}) {
  const { t } = useTranslation('marketplace')
  if (approvedAt === null && changedAt === null) return null
  return (
    <span className="k-workflow-approve__times">
      {approvedAt !== null && (
        <time dateTime={new Date(approvedAt).toISOString()} title={fullTime(approvedAt)}>
          {t('workflow.approval.approvedAt', { time: mediumAgo(approvedAt) })}
        </time>
      )}
      {approvedAt !== null && changedAt !== null && <span aria-hidden>·</span>}
      {changedAt !== null && (
        <time dateTime={new Date(changedAt).toISOString()} title={fullTime(changedAt)}>
          {t('workflow.approval.changedAt', { time: mediumAgo(changedAt) })}
        </time>
      )}
    </span>
  )
}

export function WorkflowDiff({
  entry,
  oldText,
  newText,
}: {
  entry: WireWorkflowEntry
  oldText: string
  newText: string
}) {
  const path = entry.file ? basename(entry.file) : `${entry.id}.yaml`
  return (
    <div className="k-workflow-approve__diff" data-selectable="">
      <Diff path={path} oldText={oldText} newText={newText} />
    </div>
  )
}

/**
 * What a changed workflow adds, takes away and asks for, over the diff of its file, and which of the
 * agents chosen for its steps stay.
 */
export function SecurityDiffSummary({
  prev,
  next,
  pins,
}: {
  prev: Workflow | null
  next: Workflow | null
  pins: Record<string, StepPick>
}) {
  const { t } = useTranslation('marketplace')
  if (!next) return null
  const diff = diffWorkflows(prev, next, pins)
  const hasStepsDelta =
    diff.stepsAdded.length > 0 || diff.stepsRemoved.length > 0 || diff.stepsModified.length > 0
  const hasToolsAdded = diff.toolsAdded.mcp.length > 0 || diff.toolsAdded.skills.length > 0
  const hasPinInfo = diff.pinsKept.length > 0 || diff.pinsDropped.length > 0
  if (!diff.hasBaseline && !hasPinInfo) return null

  return (
    <div
      className="k-workflow-diff-summary"
      role="region"
      aria-label={t('workflow.approval.diffSummaryLabel')}
    >
      <div className="k-workflow-diff-summary__badges">
        {diff.hasBaseline && (
          <>
            {diff.stepsAdded.length > 0 && (
              <span className="k-workflow-diff-pill" data-tone="success">
                {t('workflow.approval.diffStepsAdded', { count: diff.stepsAdded.length })}
              </span>
            )}
            {diff.stepsRemoved.length > 0 && (
              <span className="k-workflow-diff-pill" data-tone="danger">
                {t('workflow.approval.diffStepsRemoved', { count: diff.stepsRemoved.length })}
              </span>
            )}
            {diff.stepsModified.length > 0 && (
              <span className="k-workflow-diff-pill" data-tone="neutral">
                {t('workflow.approval.diffStepsModified', { count: diff.stepsModified.length })}
              </span>
            )}
            {diff.riskFlags.includes('prompt_changed') && (
              <span className="k-workflow-diff-pill" data-tone="warn">
                {t('workflow.version.promptChanged')}
              </span>
            )}
            {!hasStepsDelta && diff.metaChanged.length > 0 && (
              <span className="k-workflow-diff-pill" data-tone="neutral">
                {t('workflow.approval.diffMetaOnly')}
              </span>
            )}
            {hasToolsAdded ? (
              <span className="k-workflow-diff-pill" data-tone="warn">
                <Icon icon={Alert02Icon} size={11} />
                {t('workflow.approval.diffNewTools', {
                  tools: [...diff.toolsAdded.mcp, ...diff.toolsAdded.skills].join(', '),
                })}
              </span>
            ) : (
              <span className="k-workflow-diff-pill" data-tone="success">
                <Icon icon={Shield01Icon} size={11} />
                {t('workflow.approval.diffNoNewTools')}
              </span>
            )}
            {diff.riskFlags.includes('review_gate_removed') && (
              <span className="k-workflow-diff-pill" data-tone="warn">
                <Icon icon={Alert02Icon} size={11} />
                {t('workflow.approval.diffReviewGateRemoved')}
              </span>
            )}
            {diff.riskFlags.includes('remote_host_changed') && (
              <span className="k-workflow-diff-pill" data-tone="warn">
                <Icon icon={ComputerIcon} size={11} />
                {t('workflow.approval.diffRemoteHostChanged')}
              </span>
            )}
          </>
        )}

        {diff.pinsKept.length > 0 && (
          <span className="k-workflow-diff-pill" data-tone="success">
            <Icon icon={Tick02Icon} size={11} />
            {t('workflow.approval.diffPinsKept', { count: diff.pinsKept.length })}
          </span>
        )}
        {diff.pinsDropped.length > 0 && (
          <span className="k-workflow-diff-pill" data-tone="warn">
            <Icon icon={Alert02Icon} size={11} />
            {t('workflow.approval.diffPinsDropped', {
              count: diff.pinsDropped.length,
              steps: diff.pinsDropped.join(', '),
            })}
          </span>
        )}
      </div>

      {diff.hasBaseline && hasStepsDelta && (
        <ul className="k-workflow-diff-summary__list">
          {diff.stepsAdded.map((s) => (
            <li key={`add:${s.id}`}>
              <code>+ {s.id}</code>
              <span>{s.name}</span>
            </li>
          ))}
          {diff.stepsRemoved.map((s) => (
            <li key={`rm:${s.id}`}>
              <code>- {s.id}</code>
              <span>{s.name}</span>
            </li>
          ))}
          {diff.stepsModified.map((s) => (
            <li key={`mod:${s.id}`}>
              <code>~ {s.id}</code>
              <span>{s.changes.join(', ')}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** The approved flow and the new one side by side, so what changes is seen before approving it. */
export function FlowCompare({
  before,
  after,
  beforeLabel,
  afterLabel,
}: {
  before: Workflow
  after: Workflow
  beforeLabel?: string
  afterLabel?: string
}) {
  const { t } = useTranslation('marketplace')
  return (
    <div className="k-workflow-compare">
      <section aria-label={beforeLabel ?? t('workflow.version.inUse')}>
        <b>{beforeLabel ?? t('workflow.version.inUse')}</b>
        <FlowChart workflow={before} />
      </section>
      <section aria-label={afterLabel ?? t('workflow.version.new')}>
        <b>{afterLabel ?? t('workflow.version.new')}</b>
        <FlowChart workflow={after} />
      </section>
    </div>
  )
}

export function FileText({ text }: { text: string | null }) {
  const { t } = useTranslation('marketplace')
  if (text === null) return <p className="mkt-under">{t('workflow.file.gone')}</p>
  return (
    <pre className="k-workflow-file" data-selectable="" tabIndex={0}>
      {text}
    </pre>
  )
}

/** What the file has wrong, each where the host found it. */
export function Problems({
  workflow,
  problems,
}: {
  workflow: Workflow | null
  problems: readonly WorkflowProblem[]
}) {
  const { t, i18n } = useTranslation('marketplace')
  const where = (at: string): string | null => {
    if (!at) return null
    const step = /^steps\[(\d+)\]/.exec(at)
    const found = step && workflow?.steps[Number(step[1])]
    return found ? `${at} · ${stepName(workflow!, found.id, i18n.language)}` : at
  }
  const title = workflow
    ? t('workflow.problems.title', { count: problems.length })
    : t('workflow.problems.unreadable')
  return (
    <div className="k-workflow-problems" role="group" aria-label={title}>
      <b>{title}</b>
      <ul>
        {problems.map((problem, i) => (
          <li key={i}>
            {where(problem.at) && <code>{where(problem.at)}</code>}
            <span data-selectable="">{problem.message}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}
