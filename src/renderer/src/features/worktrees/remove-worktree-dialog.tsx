import { useEffect, useRef, useState } from 'react'
import { Folder01Icon, GitBranchIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { useShallow } from 'zustand/react/shallow'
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
import {
  DialogList,
  DialogListItem,
  DialogNote,
  DialogOption,
} from '@renderer/components/ui/dialog-parts'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { basename } from '@renderer/lib/format'
import { errorCode, errorMessage, host } from '@renderer/lib/host'
import { hostPath } from '@renderer/lib/host-paths'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import {
  closeRemoval,
  removalChoice,
  removeWorktree,
  useWorktreeRemoval,
  type Inspected,
  type RemovalQuestion,
} from './remove-worktree-model'

/** The question `askRemoveWorktree` asks, mounted once for the window. */
export function RemoveWorktreeDialog() {
  const question = useWorktreeRemoval((s) => s.question)
  const busy = useWorktreeRemoval((s) => s.busy)
  // The last question stays drawn while the dialog closes.
  const [shown, setShown] = useState(question)
  if (question && question !== shown) setShown(question)
  return (
    <AlertDialog
      protected
      surface="confirm"
      open={!!question}
      onOpenChange={(open) => !open && !busy && closeRemoval()}
    >
      {shown && <RemovalForm key={shown.id} question={shown} />}
    </AlertDialog>
  )
}

type Failure =
  { kind: 'conflict' } | { kind: 'git'; message: string } | { kind: 'other'; message: string }

function RemovalForm({ question }: { question: RemovalQuestion }) {
  const { t } = useTranslation(['sidebar', 'common'])
  const { summary, reason } = question
  const worktree = summary.worktree
  const title = sessionTitle(summary)
  const [inspected, setInspected] = useState<Inspected | null>(question.inspected)
  const [readError, setReadError] = useState<string | null>(null)
  // Each check of the worktree; 0 while the one handed in is still current.
  const [attempt, setAttempt] = useState(question.inspected ? 0 : 1)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [stopOthers, setStopOthers] = useState(false)
  const [doing, setDoing] = useState<'keep' | 'delete' | null>(null)
  const keep = useRef<HTMLButtonElement>(null)
  const others = useSessionsStore(
    useShallow((s) =>
      (inspected?.others ?? []).map((id) => {
        const other = s.byId[id]
        return other ? sessionTitle(other) : id
      }),
    ),
  )

  useEffect(() => {
    if (attempt === 0) return
    let live = true
    host('worktrees.inspect', { sessionId: summary.id }).then(
      (read) => live && setInspected(read),
      (error: unknown) => live && setReadError(errorMessage(error)),
    )
    return () => {
      live = false
    }
  }, [summary.id, attempt])

  const checkAgain = () => {
    setInspected(null)
    setReadError(null)
    setFailure(null)
    setStopOthers(false)
    setAttempt((n) => n + 1)
  }

  const remove = async (branch: 'keep' | 'delete') => {
    if (!inspected) return
    setDoing(branch)
    setFailure(null)
    useWorktreeRemoval.setState({ busy: true })
    try {
      const next = await removeWorktree(summary, branch, inspected)
      closeRemoval()
      const name = worktree?.branch ?? ''
      const keptReasons = next.worktree?.kept?.map((item) => item.reason).join('; ')
      toast(
        keptReasons
          ? keptReasons
          : next.worktree?.state === 'gone'
            ? t('worktree.removedWithBranch', { branch: name })
            : branch === 'delete'
              ? t('worktree.branchKept', { branch: name })
              : t('worktree.removed', { title }),
      )
    } catch (error) {
      const code = errorCode(error)
      setFailure(
        code === 'conflict'
          ? { kind: 'conflict' }
          : code === 'git_error'
            ? { kind: 'git', message: errorMessage(error) }
            : { kind: 'other', message: errorMessage(error) },
      )
    } finally {
      setDoing(null)
      useWorktreeRemoval.setState({ busy: false })
    }
  }

  if (!worktree) return null
  const choice = inspected ? removalChoice(inspected) : null
  const shared = others.length > 0
  const busy = doing !== null
  // A conflict needs a fresh look before anything is removed.
  const ready = inspected !== null && failure?.kind !== 'conflict' && (!shared || stopOthers)
  const spinner = (branch: 'keep' | 'delete') =>
    doing === branch && <Spinner data-icon="inline-start" />

  const branchMeta =
    inspected && choice === 'branch'
      ? t('worktree.mergedMeta', { base: worktree.base })
      : inspected && choice === 'worktree' && inspected.branchExists
        ? t('worktree.notMergedMeta', { base: worktree.base })
        : undefined

  return (
    <AlertDialogContent initialFocus={keep}>
      <AlertDialogHeader>
        <AlertDialogTitle>{t('worktree.removeTitle', { title })}</AlertDialogTitle>
        <AlertDialogDescription>
          {reason === 'archived'
            ? t('worktree.afterArchive', { title })
            : reason === 'deleting'
              ? t('worktree.afterDelete', { title })
              : t('worktree.keepsConversation')}
        </AlertDialogDescription>
      </AlertDialogHeader>

      <DialogList title={hostPath(worktree.path)}>
        <DialogListItem icon={Folder01Icon} mono meta={t('worktree.worktreeMeta')}>
          {basename(hostPath(worktree.path))}
        </DialogListItem>
        <DialogListItem icon={GitBranchIcon} mono meta={branchMeta}>
          {worktree.branch}
        </DialogListItem>
      </DialogList>

      {inspected === null && readError === null && (
        <div aria-busy className="flex flex-col gap-2 py-1">
          <span className="sr-only">{t('worktree.checking')}</span>
          <Skeleton className="h-3.5 w-3/5" />
          <Skeleton className="h-3.5 w-2/5" />
        </div>
      )}
      {readError !== null && (
        <DialogNote tone="danger">{t('worktree.inspectFailed', { error: readError })}</DialogNote>
      )}

      {inspected && shared && (
        <>
          <DialogNote tone="warn">
            <div>
              <span>{t('worktree.others', { count: others.length })}</span>
              <ul className="mt-1 list-none">
                {others.map((name, index) => (
                  <li key={inspected.others[index]} className="truncate font-medium text-primary">
                    {name}
                  </li>
                ))}
              </ul>
            </div>
          </DialogNote>
          <DialogOption
            checked={stopOthers}
            onCheckedChange={setStopOthers}
            disabled={busy}
            label={t('worktree.stopOthers', { count: others.length })}
          />
        </>
      )}

      {inspected && choice === 'atStake' && (
        <DialogNote tone="danger">
          <div>
            {inspected.uncommitted > 0 && (
              <span className="block">
                <Trans
                  t={t}
                  i18nKey="worktree.uncommitted"
                  count={inspected.uncommitted}
                  components={{ files: <b className="font-semibold text-primary" /> }}
                />
              </span>
            )}
            {inspected.unpushed > 0 && !inspected.merged && (
              <span className="block">
                <Trans
                  t={t}
                  i18nKey="worktree.unpushed"
                  count={inspected.unpushed}
                  components={{ files: <b className="font-semibold text-primary" /> }}
                />
              </span>
            )}
          </div>
        </DialogNote>
      )}

      {failure?.kind === 'conflict' && (
        <DialogNote tone="danger">{t('worktree.conflict')}</DialogNote>
      )}
      {failure?.kind === 'git' && (
        <DialogNote tone="danger">
          <div>
            <span className="block">{t('worktree.gitRefused')}</span>
            <span className="mt-1 block font-mono text-xs break-words whitespace-pre-wrap text-primary">
              {failure.message}
            </span>
            <span className="mt-1 block">{t('worktree.inUse')}</span>
          </div>
        </DialogNote>
      )}
      {failure?.kind === 'other' && <DialogNote tone="danger">{failure.message}</DialogNote>}

      <AlertDialogFooter className="sm:flex-wrap">
        {choice === 'branch' && failure?.kind !== 'conflict' && (
          <Button
            variant="outline"
            size="md"
            className="sm:mr-auto"
            disabled={!ready || busy}
            onClick={() => void remove('keep')}
          >
            {spinner('keep')}
            {t('worktree.removeKeepBranch')}
          </Button>
        )}
        <AlertDialogCancel ref={keep} disabled={busy}>
          {t('common:actions.cancel')}
        </AlertDialogCancel>
        {(readError !== null || failure?.kind === 'conflict') && (
          <Button size="md" variant="outline" onClick={checkAgain}>
            {t('worktree.checkAgain')}
          </Button>
        )}
        {failure?.kind !== 'conflict' && readError === null && (
          <Button
            size="md"
            variant="destructive"
            disabled={!ready || busy}
            onClick={() => void remove(choice === 'branch' ? 'delete' : 'keep')}
          >
            {spinner(choice === 'branch' ? 'delete' : 'keep')}
            {choice === 'branch'
              ? t('worktree.removeAll')
              : choice === 'worktree'
                ? t('worktree.removeKeepBranch')
                : t('worktree.remove')}
          </Button>
        )}
      </AlertDialogFooter>
    </AlertDialogContent>
  )
}
