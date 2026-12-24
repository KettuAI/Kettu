import { useEffect, useMemo, useState } from 'react'
import { Copy01Icon, Folder01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { WorktreeSavedCommits } from '@shared/git'
import type { TaskSummary } from '@shared/workflow'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { Button } from '@renderer/components/ui/button'
import { DialogNote, DialogOption } from '@renderer/components/ui/dialog-parts'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { copyOrTell } from '@renderer/lib/clipboard'
import { Glyph } from '@renderer/features/shell/glyph'
import { toastRemoval } from '@renderer/features/worktrees/remove-worktree-model'
import { WorktreeStake } from '@renderer/features/worktrees/worktree-stake'
import { errorMessage, host } from '@renderer/lib/host'
import { tooOldForTask } from '@renderer/lib/older-host'
import { useTasksStore } from '@renderer/stores/tasks'
import { archiveTask } from './actions'
import {
  holdReasons,
  isRemovable,
  readLeftWorktrees,
  removeLeft,
  type LeftWorktree,
} from './left-worktrees'

/**
 * Deletes ended tasks with their steps' sessions, after a confirmation that lists the worktrees
 * they leave on disk, in one list however many tasks there are.
 */
export function DeleteTasksDialog({
  tasks,
  open,
  onOpenChange,
  onDeleted,
}: {
  tasks: readonly TaskSummary[]
  open: boolean
  onOpenChange: (open: boolean) => void
  onDeleted?: () => void
}) {
  const [busy, setBusy] = useState(false)
  return (
    <AlertDialog
      protected
      surface="confirm"
      open={open}
      onOpenChange={(next) => (next || !busy) && onOpenChange(next)}
    >
      <AlertDialogContent>
        <DeleteForm
          tasks={tasks}
          busy={busy}
          setBusy={setBusy}
          close={() => onOpenChange(false)}
          onDeleted={onDeleted}
        />
      </AlertDialogContent>
    </AlertDialog>
  )
}

type Read =
  | { state: 'reading' }
  /** `left` is null when the host is too old to say. */
  | { state: 'read'; left: LeftWorktree[] | null }
  | { state: 'failed'; message: string }

function DeleteForm({
  tasks: asked,
  busy,
  setBusy,
  close,
  onDeleted,
}: {
  tasks: readonly TaskSummary[]
  busy: boolean
  setBusy: (busy: boolean) => void
  close: () => void
  onDeleted?: (() => void) | undefined
}) {
  const { t } = useTranslation(['tasks', 'sidebar', 'common'])
  // As they were when the question came up; what happens to them meanwhile asks nothing new.
  const [tasks, setTasks] = useState(asked)
  const [read, setRead] = useState<Read>({ state: 'reading' })
  const [attempt, setAttempt] = useState(0)
  const [along, setAlong] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    readLeftWorktrees(tasks).then(
      (left) => live && setRead({ state: 'read', left }),
      (error: unknown) => live && setRead({ state: 'failed', message: errorMessage(error) }),
    )
    return () => {
      live = false
    }
  }, [tasks, attempt])

  const left = useMemo(() => (read.state === 'read' ? (read.left ?? []) : []), [read])
  const removable = left.filter(isRemovable)
  const several = tasks.length > 1
  const [first] = tasks

  const remove = async () => {
    const going = along ? removable : []
    const saved: WorktreeSavedCommits[] = []
    const deleted = new Set<string>()
    let stopped = false
    setFailure(null)
    if (going.length > 0) setBusy(true)
    else close()
    try {
      for (const task of tasks) {
        // Before the task, so that one that cannot go is still listed by it.
        for (const entry of going) {
          if (entry.task.id === task.id) await removeLeft(entry, saved)
        }
        await host('tasks.delete', { taskId: task.id })
        useTasksStore.getState().removed(task.id)
        deleted.add(task.id)
      }
      if (going.length > 0) close()
      onDeleted?.()
    } catch (error) {
      stopped = true
      if (going.length === 0) toast(errorMessage(tooOldForTask(error)))
      else {
        setFailure(errorMessage(tooOldForTask(error)))
        setAlong(false)
        setRead({ state: 'reading' })
        if (deleted.size > 0) setTasks(tasks.filter((task) => !deleted.has(task.id)))
        else setAttempt((n) => n + 1)
      }
    } finally {
      setBusy(false)
      if (saved.length > 0) {
        toastRemoval({ text: t(stopped ? 'leftBehind.partly' : 'leftBehind.removed'), saved })
      }
    }
  }

  // Not knowing what stays, the question still says that the task's branch and worktree do.
  const unknown = read.state === 'failed' || (read.state === 'read' && read.left === null)
  return (
    <>
      <AlertDialogHeader>
        <AlertDialogTitle>
          {several
            ? t('menu.deleteManyTitle', { count: tasks.length })
            : t('menu.deleteTitle', { title: first?.title ?? '' })}
        </AlertDialogTitle>
        <AlertDialogDescription>
          {several
            ? t('menu.deleteManyBody')
            : unknown && first?.branch
              ? t('menu.deleteBodyBranch', { branch: first.branch })
              : t('menu.deleteBody')}
        </AlertDialogDescription>
      </AlertDialogHeader>

      {read.state === 'reading' && tasks.some((task) => task.worktreePath !== null) && (
        <div aria-busy className="flex flex-col gap-2 py-1">
          <span className="sr-only">{t('leftBehind.checking')}</span>
          <Skeleton className="h-3.5 w-3/5" />
          <Skeleton className="h-3.5 w-2/5" />
        </div>
      )}
      {read.state === 'failed' && (
        <DialogNote tone="warn">
          {t('leftBehind.checkFailed', { message: read.message })}
        </DialogNote>
      )}
      {left.length > 0 && (
        <section className="flex min-w-0 flex-col gap-1.5">
          <h3 className="m-0 text-ui leading-5 font-medium text-(--shell-ink)">
            {t('leftBehind.title', { count: left.length })}
          </h3>
          <ul className="m-0 flex max-h-[min(24rem,45vh)] min-w-0 list-none flex-col gap-3 overflow-y-auto rounded-[10px] bg-(--dialog-well) px-3 py-2.5">
            {left.map((entry) => (
              <LeftRow
                key={`${entry.task.id}:${entry.lane}`}
                entry={entry}
                named={several}
                going={along}
              />
            ))}
          </ul>
        </section>
      )}
      {removable.length > 0 && (
        <DialogOption
          checked={along}
          onCheckedChange={setAlong}
          disabled={busy}
          label={t('leftBehind.along', { count: removable.length })}
          hint={
            <>
              <span className="block">{t('leftBehind.stay', { count: removable.length })}</span>
              {removable.length < left.length && (
                <span className="block">
                  {t('leftBehind.others', { count: left.length - removable.length })}
                </span>
              )}
            </>
          }
        />
      )}
      {failure !== null && (
        <DialogNote tone="danger">{t('leftBehind.stopped', { message: failure })}</DialogNote>
      )}

      <AlertDialogFooter>
        {!several && first?.archivedAt === null && (
          <Button
            type="button"
            variant="outline"
            size="md"
            className="sm:mr-auto"
            disabled={busy}
            onClick={() => {
              close()
              archiveTask(first)
            }}
          >
            {t('sidebar:row.archiveInstead')}
          </Button>
        )}
        <AlertDialogCancel disabled={busy}>{t('common:actions.cancel')}</AlertDialogCancel>
        <Button
          size="md"
          variant="destructive"
          disabled={busy || read.state === 'reading'}
          onClick={() => void remove()}
        >
          {busy && <Spinner data-icon="inline-start" />}
          {along ? t('leftBehind.deleteBoth') : t('sidebar:row.delete')}
        </Button>
      </AlertDialogFooter>
    </>
  )
}

/** One that stays: its branch, why, where, and what goes with it once it is to be removed. */
function LeftRow({ entry, named, going }: { entry: LeftWorktree; named: boolean; going: boolean }) {
  const { t } = useTranslation('tasks')
  const reasons = [
    ...(entry.own ? [t('leftBehind.own')] : []),
    ...holdReasons(t, entry.holds),
    ...(entry.unchecked !== undefined
      ? [t('leftBehind.unchecked', { message: entry.unchecked })]
      : []),
    ...(entry.others ? [t('leftBehind.inUse', { count: entry.others })] : []),
  ]
  const copy = () => copyOrTell(entry.path, () => toast(t('kept.pathCopied')))
  return (
    <li className="flex min-w-0 flex-col gap-1.5">
      <div className="flex min-w-0 items-start gap-2">
        <Glyph icon={Folder01Icon} size={15} className="mt-0.5 shrink-0 text-(--shell-muted)" />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate font-mono text-code leading-5 text-(--shell-strong)">
            {entry.branch}
          </span>
          {named && (
            <span className="truncate text-hint text-(--shell-text)">{entry.task.title}</span>
          )}
          <span className="text-hint wrap-anywhere text-(--shell-text)">
            {reasons.length > 0 ? reasons.join(t('separator')) : t('leftBehind.nothing')}
          </span>
          <span data-selectable="" className="text-hint wrap-anywhere text-(--shell-muted)">
            {entry.path}
          </span>
        </div>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={t('kept.copyPath')}
          title={t('kept.copyPath')}
          onClick={() => void copy()}
        >
          <Glyph icon={Copy01Icon} size={14} />
        </Button>
      </div>
      {going && entry.state && <WorktreeStake inspected={entry.state} />}
    </li>
  )
}
