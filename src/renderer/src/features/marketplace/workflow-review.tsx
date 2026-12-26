// Where the user looks at a workflow before it may run: one never approved, one whose file changed
// since, or a newer version beside the one in use. What is approved is the very file they saw.

import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { WireWorkflowEntry } from '@shared/workflow'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { errorCode, errorMessage } from '@renderer/lib/host'
import { agentName } from '@renderer/stores/agents'
import { useHostScope } from '@renderer/stores/host-scope'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openSession } from '@renderer/stores/view'
import {
  DialogPart,
  MarketDialog,
  MarketDialogBody,
  MarketDialogError,
  MarketDialogFoot,
  MarketDialogHead,
} from './market-dialog'
import { MarketButton } from './market-ui'
import { workflowSubject } from './tile-art'
import { ItemTile } from './tiles'
import { approveWorkflowVersion, keepMyWorkflow, retryWorkflows } from './workflow-actions'
import {
  ChangedTimes,
  FileText,
  FlowCompare,
  Problems,
  SecurityDiffSummary,
  UnreadFile,
  WorkflowDiff,
} from './workflow-file'
import { useWorkflowFile } from './use-workflow-file'
import {
  awaitsApproval,
  choosesVersion,
  githubRepo,
  listingOrigin,
  missingTools,
} from './workflow-model'

export function WorkflowReviewDialog({
  entry,
  name,
  open,
  onOpenChange,
  onRemove,
}: {
  entry: WireWorkflowEntry
  name: string
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Deletes one that was never approved; absent where that is not offered. */
  onRemove?: () => void
}) {
  const version = choosesVersion(entry) || (entry.pending !== null && !awaitsApproval(entry))
  const done = () => onOpenChange(false)
  return (
    <MarketDialog
      open={open}
      onOpenChange={onOpenChange}
      width="broad"
      surface="install"
      className="mkt-review"
    >
      {version ? (
        <VersionForm entry={entry} name={name} onDone={done} />
      ) : (
        <ApprovalForm entry={entry} name={name} onDone={done} onRemove={onRemove} />
      )}
    </MarketDialog>
  )
}

/** Approves one the user has not approved, or whose file changed since. */
function ApprovalForm({
  entry,
  name,
  onDone,
  onRemove,
}: {
  entry: WireWorkflowEntry
  name: string
  onDone: () => void
  onRemove?: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { read, error, retry } = useWorkflowFile(entry.id, entry.hash)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [showFull, setShowFull] = useState(false)
  const [seenHash, setSeenHash] = useState(entry.hash)
  if (seenHash !== entry.hash) {
    setSeenHash(entry.hash)
    setShowFull(false)
  }
  const origin = entry.origin
  const session = useSessionsStore((s) =>
    origin?.kind === 'agent' ? (s.byId[origin.sessionId] ?? null) : null,
  )

  const approve = async () => {
    setNotice(null)
    if (!read) {
      setNotice(t('workflow.approval.notRead'))
      return
    }
    setBusy(true)
    try {
      await scope.request('workflows.approve', { workflowId: entry.id, hash: read.hash })
      await retryWorkflows(scope)
      toast(t('workflow.approval.approvedToast', { name }), undefined, { tone: 'success' })
      onDone()
    } catch (failure) {
      // The file changed since it was shown: read it again, so what is approved is what is seen.
      if (errorCode(failure) === 'conflict') {
        setNotice(t('workflow.approval.changedWhileShown'))
        await retryWorkflows(scope)
        retry()
      } else {
        setNotice(t('workflow.approval.failed', { error: errorMessage(failure) }))
      }
    } finally {
      setBusy(false)
    }
  }

  const title =
    entry.approval === 'changed'
      ? t('workflow.approval.changedTitle')
      : entry.source === 'agent'
        ? t('workflow.approval.agentTitle')
        : t('workflow.approval.title')
  const description: ReactNode =
    entry.approval === 'changed' ? (
      t('workflow.approval.changedText')
    ) : origin?.kind === 'agent' ? (
      <>
        {session ? (
          <>
            {t('workflow.approval.agentInBefore', {
              agent: agentName(origin.agentId, scope.hostId),
            })}
            <button
              type="button"
              className="k-mkt-link"
              onClick={() => openSession(session.id, session.projectPath)}
            >
              {session.title || t('workflow.approval.untitled')}
            </button>
            {t('workflow.approval.agentInAfter')}
          </>
        ) : (
          t('workflow.approval.agentText', { agent: agentName(origin.agentId, scope.hostId) })
        )}{' '}
        {t('workflow.approval.check')}
      </>
    ) : origin?.kind === 'community' ? (
      `${t('workflow.approval.communityText', { publisher: origin.handle, version: origin.version })} ${t('workflow.approval.check')}`
    ) : origin?.kind === 'github' ? (
      `${t('workflow.approval.githubText', { repo: githubRepo(origin.url) ?? 'GitHub' })} ${t('workflow.approval.check')}`
    ) : origin?.kind === 'file' ? (
      `${t('workflow.approval.fileText', { file: origin.name })} ${t('workflow.approval.check')}`
    ) : (
      `${t('workflow.approval.userText')} ${t('workflow.approval.check')}`
    )

  const missing = missingTools(entry)
  const approvedAt = read?.approved?.approvedAt ?? entry.approvedAt ?? null
  const changedAt = read?.approved?.changedAt ?? entry.changedAt ?? null
  const hasTimes = entry.approval === 'changed' && (approvedAt !== null || changedAt !== null)
  const hasDiff = entry.approval === 'changed' && read?.approved?.text != null && read.text !== null
  const showingDiff = hasDiff && !showFull
  return (
    <>
      <MarketDialogHead
        tile={<ItemTile subject={workflowSubject(entry)} />}
        title={title}
        line={name}
      />
      <MarketDialogBody>
        <p>
          {description}
          {missing.length > 0 && (
            <> {t('workflow.approval.missingTools', { tools: missing.join(', ') })}</>
          )}
        </p>
        <DialogPart
          label={
            <>
              {t(showingDiff ? 'workflow.approval.changesTitle' : 'workflow.file.title')}
              <i>
                {hasTimes ? (
                  <ChangedTimes approvedAt={approvedAt} changedAt={changedAt} />
                ) : (
                  t('workflow.approval.fileNote')
                )}
              </i>
              {hasDiff && (
                <button
                  type="button"
                  className="k-mkt-link"
                  onClick={() => setShowFull((full) => !full)}
                >
                  {showFull
                    ? t('workflow.approval.showChanges')
                    : t('workflow.approval.showFullFile')}
                </button>
              )}
            </>
          }
        >
          {error ? (
            <UnreadFile error={error} retry={retry} />
          ) : !read ? (
            <Skeleton className="k-workflow-file__skeleton" />
          ) : showingDiff ? (
            <div className="mkt-review__what">
              {read.approved?.workflow && entry.workflow && (
                <FlowCompare before={read.approved.workflow} after={entry.workflow} />
              )}
              <SecurityDiffSummary
                prev={read.approved?.workflow ?? null}
                next={entry.workflow}
                pins={entry.pins}
              />
              <WorkflowDiff entry={entry} oldText={read.approved!.text!} newText={read.text!} />
            </div>
          ) : (
            <FileText text={read.text} />
          )}
        </DialogPart>
        <MarketDialogError>{notice}</MarketDialogError>
      </MarketDialogBody>
      <MarketDialogFoot
        start={
          onRemove && (
            <MarketButton look="quiet" disabled={busy} onClick={onRemove}>
              {t('workflow.approval.delete')}
            </MarketButton>
          )
        }
      >
        <MarketButton disabled={busy} onClick={onDone}>
          {t('market.update.later')}
        </MarketButton>
        <MarketButton
          look="main"
          deed="warn"
          busy={busy}
          disabled={!read}
          onClick={() => void approve()}
        >
          {t('workflow.approval.approve')}
        </MarketButton>
      </MarketDialogFoot>
    </>
  )
}

/**
 * A new version beside the approved one: both flows, what changed in steps, prompts, tools and the
 * steps that wait for the user. Requests keep to the approved version until then. Over a file the
 * user may have edited, they take the new version or keep theirs.
 */
function VersionForm({
  entry,
  name,
  onDone,
}: {
  entry: WireWorkflowEntry
  name: string
  onDone: () => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const waiting = entry.pending!
  const { read, error, retry } = useWorkflowFile(entry.id, `${entry.hash}:${waiting.hash}`)
  const [notice, setNotice] = useState<string | null>(null)
  const choosing = choosesVersion(entry)
  const [showFile, setShowFile] = useState(choosing)
  const [busy, setBusy] = useState<'approve' | 'keep' | null>(null)
  const pending = read?.pending && read.pending.hash === waiting.hash ? read.pending : null
  const problems = pending?.problems ?? []
  const from = listingOrigin(entry)?.version ?? null
  const inUse = choosing
    ? t('workflow.version.yours')
    : from
      ? t('workflow.version.inUseNamed', { version: from })
      : undefined
  const next = waiting.version
    ? t('workflow.version.newNamed', { version: waiting.version })
    : undefined

  const failed = async (
    failure: unknown,
    message: 'workflow.approval.failed' | 'workflow.version.keepFailed',
  ) => {
    if (errorCode(failure) === 'conflict') {
      setNotice(t('workflow.approval.changedWhileShown'))
      await retryWorkflows(scope)
      retry()
    } else {
      setNotice(t(message, { error: errorMessage(failure) }))
    }
  }

  const approve = async () => {
    setNotice(null)
    if (!pending?.workflow) {
      setNotice(t('workflow.approval.notRead'))
      return
    }
    setBusy('approve')
    try {
      await approveWorkflowVersion(scope, entry, pending.hash, name)
      onDone()
    } catch (failure) {
      await failed(failure, 'workflow.approval.failed')
    } finally {
      setBusy(null)
    }
  }

  const keep = async () => {
    setNotice(null)
    setBusy('keep')
    try {
      await keepMyWorkflow(scope, entry, waiting.hash, name)
      onDone()
    } catch (failure) {
      await failed(failure, 'workflow.version.keepFailed')
    } finally {
      setBusy(null)
    }
  }

  return (
    <>
      <MarketDialogHead
        tile={<ItemTile subject={workflowSubject(entry)} />}
        title={
          choosing
            ? t(waiting.edited ? 'workflow.version.editedTitle' : 'workflow.version.mayEditedTitle')
            : waiting.version
              ? t('workflow.version.titleNamed', { version: waiting.version })
              : t('workflow.version.title')
        }
        line={name}
      />
      <MarketDialogBody>
        <p>
          {choosing
            ? t(
                awaitsApproval(entry)
                  ? 'workflow.version.editedTextUnapproved'
                  : 'workflow.version.editedText',
              )
            : from
              ? t('workflow.version.textNamed', { version: from })
              : t('workflow.version.text')}
        </p>
        {pending && problems.length > 0 && (
          <Problems workflow={pending.workflow} problems={problems} />
        )}
        {error ? (
          <UnreadFile error={error} retry={retry} />
        ) : !read ? (
          <Skeleton className="k-workflow-file__skeleton" />
        ) : !pending?.workflow || (!entry.workflow && !choosing) ? (
          <p>{t('workflow.version.unreadable')}</p>
        ) : (
          <div className="mkt-review__what">
            {entry.workflow && (
              <FlowCompare
                before={entry.workflow}
                after={pending.workflow}
                beforeLabel={inUse}
                afterLabel={next}
              />
            )}
            <DialogPart
              label={
                <>
                  {t('workflow.approval.changesTitle')}
                  <button
                    type="button"
                    className="k-mkt-link"
                    onClick={() => setShowFile((shown) => !shown)}
                  >
                    {showFile ? t('workflow.version.hideFile') : t('workflow.version.showFile')}
                  </button>
                </>
              }
            >
              <SecurityDiffSummary
                prev={entry.workflow}
                next={pending.workflow}
                pins={entry.pins}
              />
              {showFile && read.text !== null && (
                <WorkflowDiff entry={entry} oldText={read.text} newText={pending.text} />
              )}
            </DialogPart>
          </div>
        )}
        {(choosing || waiting.edited !== false) && (
          <p>
            {t(
              choosing
                ? 'workflow.version.useNewNote'
                : waiting.edited
                  ? 'workflow.version.replacesEdits'
                  : 'workflow.version.mayReplaceEdits',
            )}
          </p>
        )}
        <MarketDialogError>{notice}</MarketDialogError>
      </MarketDialogBody>
      <MarketDialogFoot
        start={
          choosing && (
            <MarketButton
              look="quiet"
              busy={busy === 'keep'}
              disabled={busy !== null}
              onClick={() => void keep()}
            >
              {t('workflow.version.keepMine')}
            </MarketButton>
          )
        }
      >
        <MarketButton disabled={busy !== null} onClick={onDone}>
          {t('workflow.version.later')}
        </MarketButton>
        <MarketButton
          look="main"
          deed="warn"
          busy={busy === 'approve'}
          disabled={!pending?.workflow || problems.length > 0 || busy !== null}
          onClick={() => void approve()}
        >
          {t(choosing ? 'workflow.version.useNew' : 'workflow.version.approveNew')}
        </MarketButton>
      </MarketDialogFoot>
    </>
  )
}
