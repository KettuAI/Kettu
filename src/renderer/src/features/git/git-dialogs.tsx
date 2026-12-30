import '@renderer/styles/git.css'
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react'
import {
  ArchiveArrowDownIcon,
  File02Icon,
  GlobalIcon,
  SquareLock02Icon,
  Tag01Icon,
  Tick02Icon,
  Upload04Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { useShallow } from 'zustand/react/shallow'
import {
  gitlabFullPath,
  isRepositoryName,
  MAX_STASH_MESSAGE_LENGTH,
  pullRequestNumberPrefix,
  type ChangedFile,
  type GitRemote,
  type GitStatus,
  type PushTag,
  type RepositoryVisibility,
} from '@shared/git'
import { resolveStashUntracked } from '@shared/git-counts'
import { SegmentedControl } from '@renderer/components/segmented-control'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import {
  DialogList,
  DialogListItem,
  DialogNote,
  DialogOption,
  DialogSub,
} from '@renderer/components/ui/dialog-parts'
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
} from '@renderer/components/ui/field'
import { Input } from '@renderer/components/ui/input'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { copyOrTell } from '@renderer/lib/clipboard'
import { errorMessage, host } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import {
  closeGitDialog,
  gitToolsOf,
  openGitDialog,
  runGitOperation,
  useGitStore,
  type GitDialog,
  type GitOperationRequest,
} from '@renderer/stores/git'
import { CommitOverwriteView, CreateTagForm } from './commit-action-dialogs'
import { CopyButton } from './copy-button'
import { dialogReturn } from './dialog-focus'
import { mergeMethodText } from './merge-method'
import { pointAnchor, type GitContextMenuAnchor } from './parts/context-menu-anchor'
import { GIT_MENU_CLASS } from './parts/menu'
import { runMerge, runStep } from './steps'
import { BranchSwitcherPopover } from './switcher'
import { failureOf, lastLine, parseConflictFiles, pushTargetOf } from './sync'
import { Glyph } from '@renderer/features/shell/glyph'

type ReturnFocus = () => HTMLElement | true

/**
 * Every project's git dialogs, mounted once for the window: the branch popover, the Files pane
 * and toasts open them, on any page, and the opener may be gone before one closes.
 */
export function GitDialogsHost() {
  const projects = useGitStore(useShallow((s) => Object.keys(s.status)))
  return projects.map((projectPath) => (
    <ProjectDialogs key={projectPath} projectPath={projectPath} />
  ))
}

function ProjectDialogs({ projectPath }: { projectPath: string }) {
  const status = useGitStore((s) => s.status[projectPath])
  const returnFocus = useCallback(() => dialogReturn(projectPath), [projectPath])
  if (!status) return null
  if (!status.repo) {
    return <NonRepoDialogs status={status} returnFocus={returnFocus} />
  }
  return <GitDialogs status={status} returnFocus={returnFocus} />
}

function NonRepoDialogs({ status, returnFocus }: { status: GitStatus; returnFocus: ReturnFocus }) {
  const dialog = useGitStore((s) => s.dialogs[status.projectPath] ?? null)
  const close = (): void => closeGitDialog(status.projectPath)
  return (
    <>
      <InitGitDialog status={status} dialog={dialog} returnFocus={returnFocus} onClose={close} />
      <Dialog open={dialog?.kind === 'log'} onOpenChange={(open) => !open && close()}>
        <DialogContent finalFocus={returnFocus} size="wide" showCloseButton>
          {dialog?.kind === 'log' && <LogView projectPath={status.projectPath} />}
        </DialogContent>
      </Dialog>
    </>
  )
}

function InitGitDialog({
  status,
  dialog,
  returnFocus,
  onClose,
}: {
  status: GitStatus
  dialog: GitDialog | null
  returnFocus: ReturnFocus
  onClose: () => void
}) {
  const { t } = useTranslation(['git', 'common'])
  const open = dialog?.kind === 'init'
  const path = hostPath(status.projectPath)
  const name = path.split(/[\\/]/).filter(Boolean).at(-1) ?? path
  return (
    <AlertDialog open={open} onOpenChange={(next) => !next && onClose()}>
      <AlertDialogContent finalFocus={returnFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle className="[overflow-wrap:anywhere]">
            {t('dialog.init.title', { name })}
          </AlertDialogTitle>
          <AlertDialogDescription className="[overflow-wrap:anywhere]">
            {t('dialog.init.description', { path })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction
            onClick={() => {
              onClose()
              void runStep(status.projectPath, { kind: 'init' })
            }}
          >
            {t('dialog.init.action')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function resolveBranchSwitcherAnchor(projectPath: string): {
  anchor: GitContextMenuAnchor
  side: 'top' | 'bottom'
  align: 'start' | 'center'
} {
  if (typeof document !== 'undefined') {
    for (const el of document.querySelectorAll<HTMLElement>('[data-git-pane-branch]')) {
      if (el.dataset.gitPaneBranch === projectPath && el.checkVisibility()) {
        return { anchor: el, side: 'bottom', align: 'start' }
      }
    }
    for (const el of document.querySelectorAll<HTMLElement>('[data-git-branch-chip]')) {
      if (el.dataset.gitBranchChip === projectPath && el.checkVisibility()) {
        return { anchor: el, side: 'top', align: 'start' }
      }
    }
  }
  const x = typeof window !== 'undefined' ? Math.round(window.innerWidth / 2) : 480
  return { anchor: pointAnchor(x, 68), side: 'bottom', align: 'center' }
}

function GitDialogs({ status, returnFocus }: { status: GitStatus; returnFocus: ReturnFocus }) {
  const dialog = useGitStore((s) => s.dialogs[status.projectPath] ?? null)
  const close = (): void => closeGitDialog(status.projectPath)
  const shown = (kind: GitDialog['kind']) => dialog?.kind === kind
  const onOpenChange = (open: boolean) => !open && close()
  const switcherOpen = shown('switchBranch') || shown('newBranch')
  const switcherAnchor = useMemo(
    () => (switcherOpen ? resolveBranchSwitcherAnchor(status.projectPath) : null),
    [switcherOpen, status.projectPath],
  )
  return (
    <>
      <BranchSwitcherPopover
        status={status}
        open={switcherOpen}
        anchor={switcherAnchor?.anchor ?? null}
        side={switcherAnchor?.side ?? 'bottom'}
        align={switcherAnchor?.align ?? 'center'}
        sideOffset={6}
        initialMode={
          dialog?.kind === 'newBranch' ? { kind: 'create', standalone: true } : { kind: 'list' }
        }
        onOpenChange={onOpenChange}
      />
      <ConfirmPushDialog
        status={status}
        dialog={dialog}
        returnFocus={returnFocus}
        onClose={close}
      />
      <DiscardDialog status={status} dialog={dialog} returnFocus={returnFocus} onClose={close} />
      <Dialog open={shown('saveStash')} onOpenChange={onOpenChange}>
        <DialogContent finalFocus={returnFocus} showCloseButton={false}>
          {dialog?.kind === 'saveStash' && (
            <SaveStashForm
              status={status}
              files={dialog.files}
              changesError={dialog.changesError}
              paths={dialog.paths}
              selectedFiles={dialog.selectedFiles}
              onClose={close}
            />
          )}
        </DialogContent>
      </Dialog>
      <DropStashDialog status={status} dialog={dialog} returnFocus={returnFocus} onClose={close} />
      <MergeDialog status={status} dialog={dialog} returnFocus={returnFocus} onClose={close} />
      <Dialog open={shown('dirtyConflict')} onOpenChange={onOpenChange}>
        <DialogContent finalFocus={returnFocus} showCloseButton={false}>
          {dialog?.kind === 'dirtyConflict' && (
            <DirtyConflictForm
              status={status}
              operation={dialog.operation}
              log={dialog.log}
              onClose={close}
            />
          )}
        </DialogContent>
      </Dialog>
      <Dialog open={shown('publishRepo')} onOpenChange={onOpenChange}>
        <DialogContent finalFocus={returnFocus} showCloseButton={false}>
          {dialog?.kind === 'publishRepo' && <PublishRepoForm status={status} onClose={close} />}
        </DialogContent>
      </Dialog>
      <Dialog open={shown('publishBranch')} onOpenChange={onOpenChange}>
        <DialogContent finalFocus={returnFocus} showCloseButton={false}>
          {dialog?.kind === 'publishBranch' && (
            <PublishBranchForm status={status} onClose={close} />
          )}
        </DialogContent>
      </Dialog>
      <Dialog open={shown('createTag')} onOpenChange={onOpenChange}>
        <DialogContent finalFocus={returnFocus} showCloseButton={false}>
          {dialog?.kind === 'createTag' && (
            <CreateTagForm
              status={status}
              oid={dialog.oid}
              shortOid={dialog.shortOid}
              subject={dialog.subject}
              onClose={close}
            />
          )}
        </DialogContent>
      </Dialog>
      <Dialog open={shown('commitOverwrite')} onOpenChange={onOpenChange}>
        <DialogContent finalFocus={returnFocus} showCloseButton={false}>
          {dialog?.kind === 'commitOverwrite' && (
            <CommitOverwriteView
              status={status}
              operation={dialog.operation}
              files={dialog.files}
              log={dialog.log}
              onClose={close}
            />
          )}
        </DialogContent>
      </Dialog>
      <Dialog open={shown('log')} onOpenChange={onOpenChange}>
        <DialogContent finalFocus={returnFocus} size="wide" showCloseButton>
          {dialog?.kind === 'log' && <LogView projectPath={status.projectPath} />}
        </DialogContent>
      </Dialog>
    </>
  )
}

/** A field's label, with an action at its end. */
function Label({
  htmlFor,
  children,
  action,
}: {
  htmlFor?: string
  children: ReactNode
  action?: ReactNode
}) {
  return (
    <div className="mb-1.5 flex items-center">
      <label htmlFor={htmlFor} className="flex-1 text-control font-medium text-primary">
        {children}
      </label>
      {action}
    </div>
  )
}

function FailureText({ log }: { log: string }) {
  return (
    <DialogNote tone="danger" className="[overflow-wrap:anywhere]">
      <span title={log}>{lastLine(log)}</span>
    </DialogNote>
  )
}

export function ConfirmPushDialog({
  status,
  dialog,
  returnFocus,
  onClose,
}: {
  status: GitStatus
  dialog: GitDialog | null
  returnFocus: ReturnFocus
  onClose: () => void
}) {
  const { t } = useTranslation(['git', 'common'])
  const confirm = dialog?.kind === 'confirmPush' ? dialog : null
  const branch = confirm?.operation.branch ?? ''
  const remote = confirm?.operation.remote ?? ''
  const count = confirm?.count ?? 0
  const toDefaultBranch = confirm?.toDefaultBranch ?? true
  const tags = confirm?.tags ?? []
  const hasTags = tags.length > 0

  const runPush = (includeTags: boolean): void => {
    if (!confirm) return
    onClose()
    const tagNames = includeTags && hasTags ? tags.map((tag) => tag.name) : undefined
    void runStep(status.projectPath, {
      ...confirm.operation,
      ...(tagNames ? { tags: tagNames } : {}),
    })
  }

  return (
    <AlertDialog open={!!confirm} onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent finalFocus={returnFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {hasTags
              ? t('dialog.confirmPush.tagsTitle', { branch, count: tags.length })
              : t('dialog.confirmPush.title', { branch })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {hasTags
              ? t('dialog.confirmPush.tagsDescription', { branch, remote, count: tags.length })
              : toDefaultBranch
                ? count > 0
                  ? t('dialog.confirmPush.description', { branch, count })
                  : t('dialog.confirmPush.descriptionUncounted', { branch })
                : t('dialog.confirmPush.tagsDescription', { branch, remote, count: tags.length })}
          </AlertDialogDescription>
          {hasTags && <DialogSub>{t('dialog.pushTags.atomicSub')}</DialogSub>}
        </AlertDialogHeader>
        {hasTags && (
          <DialogList>
            {tags.map((tag) => (
              <DialogListItem
                key={tag.name}
                icon={Tag01Icon}
                mono
                meta={t('dialog.pushTags.localTag')}
              >
                <span title={`${tag.name} (${tag.oid.slice(0, 7)})`}>{tag.name}</span>
              </DialogListItem>
            ))}
          </DialogList>
        )}
        <AlertDialogFooter>
          {hasTags && (
            <Button
              variant="outline"
              size="md"
              className="sm:mr-auto"
              onClick={() => runPush(false)}
            >
              {t('dialog.pushTags.pushBranchOnly')}
            </Button>
          )}
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          {hasTags ? (
            <AlertDialogAction onClick={() => runPush(true)}>
              {t('dialog.pushTags.pushWithTags')}
            </AlertDialogAction>
          ) : (
            <AlertDialogAction onClick={() => runPush(false)}>
              {t('dialog.confirmPush.action', { branch })}
            </AlertDialogAction>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function DiscardDialog({
  status,
  dialog,
  returnFocus,
  onClose,
}: {
  status: GitStatus
  dialog: GitDialog | null
  returnFocus: ReturnFocus
  onClose: () => void
}) {
  const { t } = useTranslation(['git', 'common'])
  const discard = dialog?.kind === 'discard' ? dialog : null
  const rawPaths = discard?.entries?.map((entry) => entry.path) ?? discard?.paths ?? []
  const uniquePaths = [...new Set(rawPaths)]
  const name =
    uniquePaths.length === 1 ? uniquePaths[0]!.slice(uniquePaths[0]!.lastIndexOf('/') + 1) : ''
  return (
    <AlertDialog open={!!discard} onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent finalFocus={returnFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {uniquePaths.length === 1
              ? t('dialog.discard.titleOne', { name })
              : t('dialog.discard.title', { count: uniquePaths.length })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t('dialog.discard.description', { count: uniquePaths.length })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={() => {
              if (!discard) return
              onClose()
              void runStep(status.projectPath, {
                kind: 'discard',
                ...(discard.paths ? { paths: discard.paths } : {}),
                ...(discard.entries ? { entries: discard.entries } : {}),
              })
            }}
          >
            {t('dialog.discard.action')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function stashPathsFor(
  selectedFiles: readonly ChangedFile[],
  includeUntracked: boolean,
): { paths: string[]; fileCount: number } {
  const included = selectedFiles.filter(
    (file) => file.status !== 'conflicted' && (includeUntracked || file.status !== 'untracked'),
  )
  const pathSet = new Set<string>()
  for (const file of included) {
    pathSet.add(file.path)
    if (file.oldPath) pathSet.add(file.oldPath)
  }
  return { paths: [...pathSet], fileCount: included.length }
}

function SaveStashForm({
  status,
  files,
  changesError,
  paths,
  selectedFiles,
  onClose,
}: {
  status: GitStatus
  files?: readonly ChangedFile[] | null
  changesError?: string | null
  paths?: string[]
  selectedFiles?: readonly ChangedFile[]
  onClose: () => void
}) {
  const { t } = useTranslation(['git', 'common'])
  const { projectPath, changes, head, operation } = status
  const running = useGitStore((s) => s.running[projectPath] ?? null)
  const messageId = useId()
  const blocked = !!operation || changes.conflicted > 0
  const unborn = head.oid === null
  const isPartial = (selectedFiles?.length ?? 0) > 0 || (paths?.length ?? 0) > 0
  const selectedCount = selectedFiles?.length ?? paths?.length ?? 0
  const selectedUntrackedCount = selectedFiles
    ? selectedFiles.filter((file) => file.status === 'untracked').length
    : 0
  const selectedTrackedCount = selectedFiles
    ? selectedFiles.filter((file) => file.status !== 'untracked' && file.status !== 'conflicted')
        .length
    : (paths?.length ?? 0)
  const trackedCount = isPartial ? selectedTrackedCount : changes.staged + changes.unstaged
  const untracked = isPartial
    ? {
        hasUntracked: selectedUntrackedCount > 0,
        exactCount: selectedUntrackedCount,
      }
    : resolveStashUntracked(changes, files, changesError)
  const hasUntracked = untracked.hasUntracked
  const [message, setMessage] = useState('')
  const [includeUntracked, setIncludeUntracked] = useState(() =>
    isPartial ? hasUntracked : trackedCount === 0 && hasUntracked,
  )
  const [error, setError] = useState<string | null>(null)
  const isStashing = running?.kind === 'stashPush'
  const hasEligibleChanges = trackedCount > 0 || (includeUntracked && hasUntracked)
  const canSave = !blocked && !unborn && hasEligibleChanges && running === null

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (!canSave) return
    setError(null)
    const trimmed = message.trim()
    const scoped =
      isPartial && selectedFiles
        ? stashPathsFor(selectedFiles, includeUntracked)
        : isPartial && paths
          ? { paths, fileCount: paths.length }
          : null
    if (scoped && scoped.paths.length === 0) return
    const done = await runStep(
      projectPath,
      {
        kind: 'stashPush',
        ...(trimmed !== '' ? { message: trimmed } : {}),
        ...(includeUntracked ? { includeUntracked: true } : {}),
        ...(scoped ? { paths: scoped.paths, fileCount: scoped.fileCount } : {}),
      },
      { quietFailure: true },
    )
    if (done) {
      onClose()
    } else {
      setError(useGitStore.getState().failed[projectPath]?.log ?? '')
    }
  }

  return (
    <form className="contents" onSubmit={(event) => void submit(event)}>
      <DialogHeader>
        <DialogTitle>
          {isPartial
            ? t('dialog.saveStash.titleMany', { count: selectedCount })
            : t('dialog.saveStash.title')}
        </DialogTitle>
        <DialogDescription>
          {isPartial
            ? t('dialog.saveStash.descriptionMany', { count: selectedCount })
            : t('dialog.saveStash.description')}
        </DialogDescription>
      </DialogHeader>
      <div>
        <Label htmlFor={messageId}>{t('pane.stash.messageLabel')}</Label>
        <Input
          id={messageId}
          value={message}
          autoFocus
          maxLength={MAX_STASH_MESSAGE_LENGTH}
          placeholder={t('pane.stash.messagePlaceholder')}
          disabled={isStashing}
          className="h-8.5 text-control"
          onChange={(event) => {
            setMessage(event.target.value)
            if (error !== null) setError(null)
          }}
          onKeyDown={(event) => {
            if ((event.nativeEvent.isComposing || event.keyCode === 229) && event.key === 'Enter') {
              event.preventDefault()
            }
          }}
        />
      </div>
      {hasUntracked && (
        <DialogOption
          checked={includeUntracked}
          disabled={isStashing}
          onCheckedChange={setIncludeUntracked}
          label={
            untracked.exactCount !== null && untracked.exactCount > 0
              ? t('pane.stash.includeUntrackedCount', { count: untracked.exactCount })
              : t('pane.stash.includeUntracked')
          }
        />
      )}
      {error !== null && <FailureText log={error} />}
      <DialogFooter>
        <DialogClose render={<Button variant="outline" size="md" disabled={isStashing} />}>
          {t('common:actions.cancel')}
        </DialogClose>
        <Button type="submit" size="md" disabled={!canSave}>
          {isStashing ? (
            <Spinner data-icon="inline-start" />
          ) : (
            <Glyph icon={ArchiveArrowDownIcon} data-icon="inline-start" />
          )}
          {t('pane.stash.saveAction')}
        </Button>
      </DialogFooter>
    </form>
  )
}

function DropStashDialog({
  status,
  dialog,
  returnFocus,
  onClose,
}: {
  status: GitStatus
  dialog: GitDialog | null
  returnFocus: ReturnFocus
  onClose: () => void
}) {
  const { t } = useTranslation(['git', 'common'])
  const drop = dialog?.kind === 'dropStash' ? dialog : null
  const entry = drop?.entry ?? null
  return (
    <AlertDialog
      protected
      surface="confirm"
      open={!!drop}
      onOpenChange={(open) => !open && onClose()}
    >
      <AlertDialogContent finalFocus={returnFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t('dialog.dropStash.title', { ref: entry?.ref ?? '' })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {entry?.message
              ? t('dialog.dropStash.descriptionWithMessage', { message: entry.message })
              : t('dialog.dropStash.description')}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={() => {
              if (!entry) return
              onClose()
              void runStep(status.projectPath, {
                kind: 'stashDrop',
                ref: entry.ref,
                oid: entry.oid,
              })
            }}
          >
            {t('dialog.dropStash.action')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function MergeDialog({
  status,
  dialog,
  returnFocus,
  onClose,
}: {
  status: GitStatus
  dialog: GitDialog | null
  returnFocus: ReturnFocus
  onClose: () => void
}) {
  const { t } = useTranslation(['git', 'common'])
  const merge = dialog?.kind === 'merge' ? dialog : null
  const number = merge ? `${pullRequestNumberPrefix(merge.pr)}${merge.pr.number}` : ''
  return (
    <AlertDialog
      protected
      surface="confirm"
      open={!!merge}
      onOpenChange={(open) => !open && onClose()}
    >
      <AlertDialogContent finalFocus={returnFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle className="[overflow-wrap:anywhere]">
            {t('merge.confirm.title', { number, base: merge?.request.base ?? '' })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {merge &&
              t(
                merge.request.deleteBranch
                  ? 'merge.confirm.descriptionDeleteBranch'
                  : 'merge.confirm.description',
                {
                  method: mergeMethodText(merge.pr, merge.request.method),
                  oid: merge.request.headOid.slice(0, 7),
                },
              )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction
            onClick={() => {
              if (!merge) return
              onClose()
              void runMerge(status.projectPath, merge.pr, merge.request)
            }}
          >
            {t('merge.action')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

const CONFLICT_FILES_SHOWN = 6

function DirtyConflictForm({
  status,
  operation,
  log,
  onClose,
}: {
  status: GitStatus
  operation: Extract<GitOperationRequest, { kind: 'switch' | 'pull' }>
  log: string
  onClose: () => void
}) {
  const { t } = useTranslation(['git', 'common'])
  const { projectPath, changes } = status
  const messageId = useId()
  const untracked = resolveStashUntracked(changes)
  const mentionsUntracked = /untracked/i.test(log)
  const [message, setMessage] = useState('')
  const [includeUntracked, setIncludeUntracked] = useState(
    () => mentionsUntracked || (changes.staged + changes.unstaged === 0 && untracked.hasUntracked),
  )
  const [busy, setBusy] = useState<'stashing' | 'continuing' | null>(null)
  const [stashedOnce, setStashedOnce] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const conflictFiles = useMemo(() => parseConflictFiles(log), [log])
  const shownFiles = conflictFiles.slice(0, CONFLICT_FILES_SHOWN)
  const extraFiles = conflictFiles.length - shownFiles.length
  const showUntrackedOption = untracked.hasUntracked || mentionsUntracked || includeUntracked

  const hasRemainingChanges =
    changes.staged + changes.unstaged > 0 || (includeUntracked && untracked.hasUntracked)

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (busy !== null) return
    setError(null)

    const shouldStash = !stashedOnce || hasRemainingChanges
    if (shouldStash) {
      setBusy('stashing')
      const trimmed = message.trim()
      const stashed = await runGitOperation(projectPath, {
        kind: 'stashPush',
        ...(trimmed !== '' ? { message: trimmed } : {}),
        ...(includeUntracked ? { includeUntracked: true } : {}),
      })
      if (!stashed) {
        setBusy(null)
        setError(useGitStore.getState().failed[projectPath]?.log ?? '')
        return
      }
      setStashedOnce(true)
    }

    setBusy('continuing')
    const continued = await runGitOperation(projectPath, operation)
    setBusy(null)
    if (continued) {
      onClose()
      const title =
        operation.kind === 'pull'
          ? t('result.stashedAndPulled')
          : operation.create
            ? t('result.stashedAndCreated', { branch: operation.branch })
            : t('result.stashedAndSwitched', { branch: operation.branch })
      toast(title, undefined, { tone: 'success' })
      return
    }
    const nextLog = useGitStore.getState().failed[projectPath]?.log ?? ''
    if (!includeUntracked && /untracked/i.test(nextLog)) {
      setIncludeUntracked(true)
    }
    setError(nextLog)
  }

  const title =
    operation.kind === 'switch'
      ? t('dialog.dirtyConflict.switchTitle', { branch: operation.branch })
      : t('dialog.dirtyConflict.pullTitle')

  const actionLabel =
    busy === 'stashing'
      ? t('dialog.dirtyConflict.stashing')
      : busy === 'continuing'
        ? t('dialog.dirtyConflict.continuing')
        : operation.kind === 'switch'
          ? t('dialog.dirtyConflict.stashAndSwitch')
          : t('dialog.dirtyConflict.stashAndPull')

  return (
    <form className="contents" onSubmit={(event) => void submit(event)}>
      <DialogHeader>
        <DialogTitle className="truncate">{title}</DialogTitle>
        <DialogDescription>
          {operation.kind === 'switch'
            ? t('dialog.dirtyConflict.descriptionSwitch')
            : t('dialog.dirtyConflict.description')}
        </DialogDescription>
      </DialogHeader>
      {shownFiles.length > 0 && (
        <DialogList>
          {shownFiles.map((file) => (
            <DialogListItem key={file} mono icon={File02Icon}>
              <span title={file}>{file}</span>
            </DialogListItem>
          ))}
          {extraFiles > 0 && (
            <DialogListItem>{t('timeline.more', { count: extraFiles })}</DialogListItem>
          )}
        </DialogList>
      )}
      <div>
        <Label htmlFor={messageId}>{t('dialog.dirtyConflict.messageLabel')}</Label>
        <Input
          id={messageId}
          value={message}
          maxLength={MAX_STASH_MESSAGE_LENGTH}
          placeholder={t('dialog.dirtyConflict.messagePlaceholder')}
          disabled={busy !== null}
          className="h-8.5 text-control"
          onChange={(event) => setMessage(event.target.value)}
          onKeyDown={(event) => {
            if ((event.nativeEvent.isComposing || event.keyCode === 229) && event.key === 'Enter') {
              event.preventDefault()
            }
          }}
        />
      </div>
      {showUntrackedOption && (
        <DialogOption
          checked={includeUntracked}
          disabled={busy !== null}
          onCheckedChange={setIncludeUntracked}
          label={
            untracked.exactCount !== null && untracked.exactCount > 0
              ? t('pane.stash.includeUntrackedCount', { count: untracked.exactCount })
              : t('pane.stash.includeUntracked')
          }
        />
      )}
      {stashedOnce && error !== null && (
        <DialogNote tone="info">{t('dialog.dirtyConflict.alreadyStashed')}</DialogNote>
      )}
      {error !== null && <FailureText log={error} />}
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          size="md"
          className="sm:mr-auto"
          disabled={busy !== null}
          onClick={() => openGitDialog(projectPath, { kind: 'log' })}
        >
          {t('failure.showLog')}
        </Button>
        <DialogClose render={<Button variant="outline" size="md" disabled={busy !== null} />}>
          {t('common:actions.cancel')}
        </DialogClose>
        <Button type="submit" size="md" disabled={busy !== null} data-stash-and-continue="">
          {busy !== null ? (
            <Spinner data-icon="inline-start" />
          ) : (
            <Glyph icon={ArchiveArrowDownIcon} data-icon="inline-start" />
          )}
          {actionLabel}
        </Button>
      </DialogFooter>
    </form>
  )
}

/** The repository's remotes, loaded while a dialog that picks one shows. */
function useRemotes(projectPath: string): { remotes: GitRemote[] | null; error: string | null } {
  const [state, setState] = useState<{ remotes: GitRemote[] | null; error: string | null }>({
    remotes: null,
    error: null,
  })
  useEffect(() => {
    let live = true
    host('git.branches', { projectPath }).then(
      (list) => live && setState({ remotes: list.remotes, error: null }),
      (error: unknown) => live && setState({ remotes: null, error: errorMessage(error) }),
    )
    return () => {
      live = false
    }
  }, [projectPath])
  return state
}

/** Compact host/path for a GitHub or GitLab remote, else its URL. */
function remoteWhere(remote: GitRemote): string {
  if (remote.github) return `github.com/${remote.github.owner}/${remote.github.repo}`
  if (remote.gitlab) return `${remote.gitlab.host}/${gitlabFullPath(remote.gitlab)}`
  return remote.url
}

/** Unpushed local tags for `branch` missing from `remote`, fetched on demand for publish. */
function usePushTags(
  projectPath: string,
  remote: string | null,
  branch: string,
): { tags: PushTag[]; loading: boolean } {
  const [state, setState] = useState<{
    key: string | null
    tags: PushTag[]
  }>({ key: null, tags: [] })
  const key = remote && branch ? `${remote}\0${branch}` : null

  useEffect(() => {
    if (!remote || !branch) return
    let live = true
    const currentKey = `${remote}\0${branch}`
    host('git.pushTags', { projectPath, remote, branch }).then(
      (tags) => live && setState({ key: currentKey, tags }),
      () => live && setState({ key: currentKey, tags: [] }),
    )
    return () => {
      live = false
    }
  }, [projectPath, remote, branch])

  if (key === null) return { tags: [], loading: false }
  return { tags: state.key === key ? state.tags : [], loading: state.key !== key }
}

export function PublishBranchForm({ status, onClose }: { status: GitStatus; onClose: () => void }) {
  const { t } = useTranslation(['git', 'common'])
  const { projectPath } = status
  const branch = status.head.branch ?? ''
  const { remotes, error: loadError } = useRemotes(projectPath)
  const [picked, setPicked] = useState<string | null>(null)
  const remote = picked ?? pushTargetOf(status)?.remote ?? remotes?.[0]?.name ?? null
  const { tags, loading: tagsLoading } = usePushTags(projectPath, remote, branch)
  const [busy, setBusy] = useState<'branch' | 'tags' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const hasTags = !tagsLoading && tags.length > 0

  const submitMode = async (includeTags: boolean): Promise<void> => {
    if (!remote || busy !== null || tagsLoading) return
    const selectedTags = includeTags && tags.length > 0 ? tags.map((tag) => tag.name) : undefined
    setBusy(selectedTags ? 'tags' : 'branch')
    setError(null)
    const done = await runStep(
      projectPath,
      { kind: 'publishBranch', remote, ...(selectedTags ? { tags: selectedTags } : {}) },
      { quietFailure: true },
    )
    setBusy(null)
    if (done) onClose()
    else setError(useGitStore.getState().failed[projectPath]?.log ?? '')
  }

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    void submitMode(hasTags)
  }

  const errorKind = error !== null ? failureOf(error) : null

  return (
    <form className="contents" onSubmit={submit}>
      <DialogHeader>
        <DialogTitle className="truncate">
          {t('dialog.publishBranch.title', { branch })}
        </DialogTitle>
        <DialogDescription>
          <Trans
            t={t}
            i18nKey="dialog.publishBranch.description"
            values={{ remote: remote ?? 'origin' }}
            components={{ remote: <span className="font-mono text-command text-primary" /> }}
          />
        </DialogDescription>
      </DialogHeader>
      <div>
        <Label htmlFor="publish-remote">{t('dialog.publishBranch.remote')}</Label>
        {loadError ? (
          <DialogNote tone="danger">{loadError.split('\n')[0]}</DialogNote>
        ) : (
          <Select
            value={remote}
            items={(remotes ?? []).map((r) => ({ value: r.name, label: r.name }))}
            onValueChange={(next) => {
              if (!next) return
              setPicked(next as string)
              setError(null)
            }}
          >
            <SelectTrigger
              id="publish-remote"
              className="w-full text-control data-[size=default]:h-8.5 [&>svg:last-child]:size-3.25 [&>svg:last-child]:text-tertiary"
            >
              <SelectValue>
                {(name: string | null) => {
                  const r = remotes?.find((item) => item.name === name)
                  return r ? <RemoteLabel remote={r} /> : name
                }}
              </SelectValue>
            </SelectTrigger>
            <SelectContent className={GIT_MENU_CLASS}>
              <SelectGroup>
                {(remotes ?? []).map((r) => (
                  <SelectItem key={r.name} value={r.name} title={`${r.name} · ${remoteWhere(r)}`}>
                    <RemoteLabel remote={r} />
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        )}
      </div>
      {tagsLoading && (
        <p className="inline-flex items-center gap-1.5 text-caption text-tertiary">
          <Spinner className="size-3" />
          {t('dialog.pushTags.checking')}
        </p>
      )}
      {hasTags && (
        <DialogNote tone="info">
          {t('dialog.pushTags.publishNote', { count: tags.length })}
        </DialogNote>
      )}
      {error !== null &&
        (errorKind === 'atomicUnsupported' ? (
          <DialogNote tone="danger" className="[overflow-wrap:anywhere]">
            <span title={error}>
              {t('failure.atomicUnsupported', { operation: t('failure.operation.publish') })}
            </span>
          </DialogNote>
        ) : (
          <FailureText log={error} />
        ))}
      <DialogFooter>
        {hasTags && (
          <Button
            type="button"
            variant="outline"
            size="md"
            className="sm:mr-auto"
            disabled={!remote || busy !== null}
            onClick={() => void submitMode(false)}
          >
            {busy === 'branch' && <Spinner data-icon="inline-start" />}
            {t('dialog.pushTags.publishBranchOnly')}
          </Button>
        )}
        <DialogClose render={<Button variant="outline" size="md" />}>
          {t('common:actions.cancel')}
        </DialogClose>
        {hasTags ? (
          <Button type="submit" size="md" disabled={!remote || busy !== null}>
            {busy === 'tags' ? (
              <Spinner data-icon="inline-start" />
            ) : (
              <Glyph icon={Upload04Icon} data-icon="inline-start" />
            )}
            {t('dialog.pushTags.publishWithTags')}
          </Button>
        ) : (
          <Button type="submit" size="md" disabled={!remote || busy !== null || tagsLoading}>
            {busy !== null ? (
              <Spinner data-icon="inline-start" />
            ) : (
              <Glyph icon={Upload04Icon} data-icon="inline-start" />
            )}
            {t('dialog.publishBranch.action')}
          </Button>
        )}
      </DialogFooter>
    </form>
  )
}

function RemoteLabel({ remote }: { remote: GitRemote }) {
  return (
    <span className="min-w-0 truncate">
      {remote.name} <span className="text-tertiary">· {remoteWhere(remote)}</span>
    </span>
  )
}

/** Settings under the fields, one per row: the label and a line about it, the control at the end. */
function Rows({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-col divide-y divide-subtle border-t border-subtle">{children}</div>
  )
}

function Row({
  label,
  description,
  children,
}: {
  label: string
  description?: ReactNode
  children: ReactNode
}) {
  return (
    <Field
      orientation="horizontal"
      className="min-h-12 gap-4 py-1.5 has-[>[data-slot=field-content]]:items-center"
    >
      <FieldContent>
        <FieldLabel>{label}</FieldLabel>
        {description && (
          <FieldDescription className="text-xs text-tertiary">{description}</FieldDescription>
        )}
      </FieldContent>
      {children}
    </Field>
  )
}

function folderName(root: string): string {
  const name = root.split(/[\\/]/).filter(Boolean).at(-1) ?? ''
  return name.replace(/[^A-Za-z0-9_.-]+/g, '-')
}

function PublishRepoForm({ status, onClose }: { status: GitStatus; onClose: () => void }) {
  const { t } = useTranslation(['git', 'common'])
  const gh = useGitStore((s) => gitToolsOf(s, hostOfPath(status.projectPath))?.gh ?? null)
  const busy = useGitStore((s) => s.running[status.projectPath]?.kind === 'publishRepo')
  const failed = useGitStore((s) =>
    s.failed[status.projectPath]?.kind === 'publishRepo' ? s.failed[status.projectPath] : null,
  )
  const [name, setName] = useState(() => folderName(status.repo?.root ?? status.projectPath))
  const [visibility, setVisibility] = useState<RepositoryVisibility>('private')
  const valid = isRepositoryName(name)

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (!valid || busy) return
    const done = await runStep(
      status.projectPath,
      { kind: 'publishRepo', name, visibility },
      { quietFailure: true },
    )
    if (done) onClose()
  }

  if (gh?.state !== 'ready') {
    return (
      <>
        <DialogHeader>
          <DialogTitle>{t('dialog.publish.title')}</DialogTitle>
          <DialogDescription>
            {gh?.state === 'signed-out' ? (
              t('dialog.publish.ghSignedOut')
            ) : (
              <Trans
                t={t}
                i18nKey="dialog.publish.ghMissing"
                components={{
                  cli: <a href="https://cli.github.com" target="_blank" rel="noreferrer" />,
                }}
              />
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="flex items-center gap-2 rounded-lg bg-code-block py-1 pr-1 pl-3">
          <code className="flex-1 font-mono text-code">gh auth login</code>
          <CopyButton text="gh auth login" label={t('prPart.copyCommand')} />
        </div>
        <DialogFooter showCloseButton />
      </>
    )
  }

  return (
    <form className="contents" onSubmit={(event) => void submit(event)}>
      <DialogHeader>
        <DialogTitle>{t('dialog.publish.title')}</DialogTitle>
        <DialogDescription>{t('dialog.publish.description')}</DialogDescription>
      </DialogHeader>
      <Field data-invalid={!valid || undefined}>
        <FieldLabel htmlFor="publish-name">{t('dialog.publish.name')}</FieldLabel>
        <Input
          id="publish-name"
          value={name}
          autoFocus
          spellCheck={false}
          aria-invalid={!valid || undefined}
          onChange={(event) => setName(event.target.value.trim())}
        />
        {!valid && <FieldError>{t('dialog.publish.nameInvalid')}</FieldError>}
      </Field>
      <Rows>
        <Row
          label={t('dialog.publish.visibility')}
          description={gh.account && t('dialog.publish.account', { account: gh.account })}
        >
          <SegmentedControl
            aria-label={t('dialog.publish.visibility')}
            value={visibility}
            onChange={setVisibility}
            className="w-fit shrink-0"
            segments={[
              {
                value: 'private',
                label: (
                  <span className="flex items-center gap-1.5">
                    <Glyph icon={SquareLock02Icon} className="size-3.5" />
                    {t('dialog.publish.private')}
                  </span>
                ),
              },
              {
                value: 'public',
                label: (
                  <span className="flex items-center gap-1.5">
                    <Glyph icon={GlobalIcon} className="size-3.5" />
                    {t('dialog.publish.public')}
                  </span>
                ),
              },
            ]}
          />
        </Row>
      </Rows>
      {failed && (
        <p className="text-xs leading-normal text-danger [overflow-wrap:anywhere]">
          {t(`failure.${failed.busy ? 'busy' : failureOf(failed.log)}`, {
            operation: t('failure.operation.publish'),
            detail: lastLine(failed.log),
          })}
        </p>
      )}
      <DialogFooter>
        <DialogClose render={<Button variant="outline" size="md" />}>
          {t('common:actions.cancel')}
        </DialogClose>
        <Button type="submit" size="md" disabled={!valid || busy}>
          {busy && <Spinner data-icon="inline-start" />}
          {t('dialog.publish.action')}
        </Button>
      </DialogFooter>
    </form>
  )
}

const LOG_TITLE = {
  fetch: 'failure.operation.fetch',
  pull: 'failure.operation.pull',
  push: 'failure.operation.push',
  publishBranch: 'failure.operation.publish',
  publishRepo: 'failure.operation.publish',
  switch: 'failure.operation.switch',
  commit: 'failure.operation.commit',
  amend: 'failure.operation.amend',
  init: 'failure.operation.init',
  discard: 'failure.operation.discard',
  stashPush: 'failure.operation.stash',
  stashApply: 'failure.operation.stashApply',
  stashPop: 'failure.operation.stashPop',
  stashDrop: 'failure.operation.stashDrop',
  createTag: 'failure.operation.createTag',
  cherryPick: 'failure.operation.cherryPick',
  revert: 'failure.operation.revert',
  continueOperation: 'failure.operation.continueOperation',
  abortOperation: 'failure.operation.abortOperation',
} as const

/** The failed operation's whole output, as git wrote it, with Copy. */
function LogView({ projectPath }: { projectPath: string }) {
  const { t } = useTranslation(['git', 'common'])
  const failed = useGitStore((s) => s.failed[projectPath] ?? null)
  const [copied, setCopied] = useState(false)
  const log = failed?.log ?? ''
  const copy = (): void => {
    void copyOrTell(log, () => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    })
  }
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {t('dialog.log.title', { operation: t(LOG_TITLE[failed?.kind ?? 'push']) })}
        </DialogTitle>
      </DialogHeader>
      {/* git aligns its output in columns, so lines scroll rather than wrap. */}
      <pre
        data-selectable=""
        className="max-h-75 overflow-auto rounded-code border border-subtle bg-code-block px-3.5 py-3 font-mono text-code whitespace-pre"
      >
        {log || t('dialog.log.empty')}
      </pre>
      <DialogFooter>
        <Button variant="outline" size="md" disabled={!log} onClick={copy}>
          {copied && <Glyph icon={Tick02Icon} data-icon="inline-start" />}
          {copied ? t('common:actions.copied') : t('dialog.log.copy')}
        </Button>
      </DialogFooter>
    </>
  )
}
