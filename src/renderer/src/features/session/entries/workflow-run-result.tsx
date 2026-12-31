// What a workflow came to, in its card: what it says of it, what it delivered, the files not
// committed yet, and what can be done with the workflow itself.

import { useState } from 'react'
import { File01Icon, MoreHorizontalIcon, Store01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ChangedFile } from '@shared/git'
import { MARKET_WAIT_MS } from '@shared/market-publish'
import type { TaskDeliveryEntry, ThreadState } from '@shared/thread'
import type { TaskDeliverable, TaskStatus } from '@shared/workflow'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { FileTypeIcon } from '@renderer/features/files/file-type-icon'
import { useKnownChanges } from '@renderer/features/git/use-git-data'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { DeliverableRows } from '@renderer/features/tasks/deliverables'
import { useTaskView } from '@renderer/features/tasks/use-task'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { tooOldForTask } from '@renderer/lib/older-host'
import { rowGlide } from '@renderer/lib/row-glide'
import { agentName } from '@renderer/stores/agents'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openTaskOn } from '@renderer/stores/task-absence'
import { useThreadsStore } from '@renderer/stores/threads'
import { useHostWorkflows, useWorkflowsStore } from '@renderer/stores/workflows'
import { WORKFLOW_ICON } from '../new-session/workflow-picks'
import type { RunChanges } from './workflow-run-changes'

const SHOWN_FILES = 3

const files = rowGlide('.ks-flow__file')

function Counts({ added, deleted }: { added: number | null; deleted: number | null }) {
  if (!added && !deleted) return null
  return (
    <span className="ks-flow__counts">
      <b>+{added ?? 0}</b>
      <b>−{deleted ?? 0}</b>
    </span>
  )
}

/** The files not committed yet: by name when another view already read the list, else counted. */
function UncommittedFiles({
  changes,
  deliverables,
}: {
  changes: RunChanges
  deliverables: readonly TaskDeliverable[]
}) {
  const { t } = useTranslation('session')
  const { folder } = changes
  const known = useKnownChanges(folder)
  if (!folder || changes.count === 0) return null
  const delivered = (file: ChangedFile) =>
    deliverables.some(
      (item) =>
        item.kind === 'file' && (item.path === file.path || item.path.endsWith(`/${file.path}`)),
    )
  // A list read before the latest change is not shown: its names would not match the count.
  const named = known?.length === changes.count ? known.filter((file) => !delivered(file)) : null
  if (named?.length === 0) return null
  const shown = named?.slice(0, SHOWN_FILES) ?? []
  const more = named ? named.length - shown.length : 0
  return (
    <div className="ks-flow__files" ref={files}>
      {shown.map((file) => {
        const cut = file.path.lastIndexOf('/') + 1
        return (
          <button
            key={file.path}
            type="button"
            className="ks-flow__file"
            title={file.path}
            onClick={() => changes.openFile(file)}
          >
            <FileTypeIcon path={file.path} projectPath={folder} className="size-4 shrink-0" />
            <span className="ks-flow__path">
              <i>{file.path.slice(0, cut)}</i>
              <span>{file.path.slice(cut)}</span>
            </span>
            <Counts added={file.insertions} deleted={file.deletions} />
          </button>
        )
      })}
      {(!named || more > 0) && (
        <button type="button" className="ks-flow__file" onClick={changes.open}>
          <Glyph icon={File01Icon} size={16} />
          <span className="ks-flow__path">
            <i>
              {named
                ? t('workflow.run.moreFiles', { count: more })
                : t('workflow.run.uncommitted', { count: changes.count })}
            </i>
          </span>
          {!named && (
            <Counts
              added={changes.changes?.insertions ?? null}
              deleted={changes.changes?.deletions ?? null}
            />
          )}
        </button>
      )}
    </div>
  )
}

/** The words, deliveries and files of a workflow that ended; nothing while there are none. */
export function RunResult({
  sessionId,
  hostId,
  status,
  says,
  halfway,
  deliverables,
  changes,
}: {
  sessionId: string
  hostId: string | null
  status: Exclude<TaskStatus, 'running'>
  says: string | undefined
  /** The steps that were at work when the user ended it as good as it is. */
  halfway: readonly string[]
  deliverables: TaskDeliverable[]
  /** Absent when the folder's files may be from later work. */
  changes: RunChanges | null
}) {
  const { t } = useTranslation('session')
  const projectPath = useSessionsStore((s) => s.byId[sessionId]?.projectPath ?? null)
  // Files that are only counted say themselves that they are not committed.
  const listed = useKnownChanges(changes?.folder ?? null)?.length === changes?.count
  const uncommitted = Boolean(changes?.count) && listed
  let text = says?.trim()
  if (status === 'cancelled') {
    text = t(uncommitted ? 'workflow.run.keptUncommitted' : 'workflow.run.kept')
  } else if (halfway.length > 0) {
    text = t(uncommitted ? 'workflow.run.halfwayUncommitted' : 'workflow.run.halfway', {
      count: halfway.length,
      step: halfway.join(t('cards.listSeparator')),
    })
  }
  if (!text && deliverables.length === 0 && !changes?.count) return null
  return (
    <div className="ks-flow__result">
      {text && <p data-selectable="">{text}</p>}
      <DeliverableRows
        deliverables={deliverables}
        panel={sessionId}
        projectPath={projectPath}
        local={hostId === null}
      />
      {changes && <UncommittedFiles changes={changes} deliverables={deliverables} />}
    </div>
  )
}

/**
 * Whether the publish the user last asked for still waits: the agent has opened no card for it
 * yet, or the one it opened is unanswered.
 */
function publishWaits(thread: ThreadState | null | undefined, entry: TaskDeliveryEntry): boolean {
  if (entry.publishAsked === undefined) return false
  if (!thread) return true
  // Its cards come after it, so the walk back stops there.
  for (let i = thread.order.length - 1; i >= 0 && thread.order[i] !== entry.id; i--) {
    const card = thread.byId[thread.order[i]!]
    if (card?.kind !== 'market_publish' || card.fromTask?.taskId !== entry.taskId) continue
    // A card opened before the user asked again answered an earlier ask.
    if (card.expiresAt - MARKET_WAIT_MS < entry.publishAsked) return true
    return card.outcome === null
  }
  return true
}

/** What can be done with a workflow the agent wrote: kept as the user's own, or published. */
export function WrittenActions({
  hostId,
  taskId,
  onError,
}: {
  hostId: string | null
  taskId: string
  onError: (error: string | null) => void
}) {
  const { t } = useTranslation('session')
  const { view } = useTaskView(taskId)
  const { entries } = useHostWorkflows(hostId)
  const [busy, setBusy] = useState(false)
  const saved = !!view && entries.some((entry) => entry.hash === view.workflowHash)
  const run = async (request: () => Promise<unknown>) => {
    setBusy(true)
    onError(null)
    try {
      await request()
    } catch (caught) {
      onError(errorMessage(tooOldForTask(caught)))
    } finally {
      setBusy(false)
    }
  }
  const save = async () => {
    await hostAt(hostId, 'tasks.saveWorkflow', { taskId })
    useWorkflowsStore.getState().changed(hostId)
  }
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              size="icon-compact"
              variant="ghost"
              disabled={busy}
              aria-label={t('workflow.run.more')}
              title={t('workflow.run.more')}
            />
          }
        >
          <Glyph icon={MoreHorizontalIcon} size={16} />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem
            onClick={() => void run(() => hostAt(hostId, 'tasks.publishWorkflow', { taskId }))}
          >
            <MenuGlyph icon={Store01Icon} />
            {t('workflow.delivery.publish')}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => openTaskOn(taskId, hostId)}>
            <MenuGlyph icon={WORKFLOW_ICON} />
            {t('workflow.delivery.openTask')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Button
        size="compact"
        variant="ghost"
        disabled={saved || busy}
        onClick={() => void run(save)}
      >
        {t(saved ? 'workflow.delivery.saved' : 'workflow.delivery.save')}
      </Button>
    </>
  )
}

/** Says that the agent is at work on a version to publish, until its card asks about it. */
export function PublishNote({
  sessionId,
  hostId,
  entry,
}: {
  sessionId: string
  hostId: string | null
  entry: TaskDeliveryEntry
}) {
  const { t } = useTranslation('session')
  const waits = useThreadsStore((s) => publishWaits(s.replicas[sessionId]?.state, entry))
  if (!waits || !entry.written) return null
  return (
    <p className="ks-flow__note">
      {t('workflow.delivery.publishAsked', { agent: agentName(entry.written.agentId, hostId) })}
    </p>
  )
}
