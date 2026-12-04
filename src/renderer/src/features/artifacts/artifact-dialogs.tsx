import { useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { documentFileName, projectFileProblem } from '@shared/artifact-project-file'
import { ARTIFACT_TITLE_CHARS, longer } from '@shared/artifacts'
import { CLOUDFLARE_FREE_WORKERS } from '@shared/sharing'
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
import { Checkbox } from '@renderer/components/ui/checkbox'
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
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
} from '@renderer/components/ui/field'
import { Input } from '@renderer/components/ui/input'
import { Switch } from '@renderer/components/ui/switch'
import { toast } from '@renderer/components/ui/toast'
import { basename } from '@renderer/lib/format'
import { errorCode, errorMessage, host } from '@renderer/lib/host'
import { useHostContext } from '@renderer/lib/host-features'
import {
  askArtifactDialog,
  deleteArtifact,
  eraseArtifact,
  renameArtifact,
  useArtifactsStore,
  type ArtifactDialog,
} from '@renderer/stores/artifacts'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { artifactSharing } from './artifact-host'
import { runBatchErase, runBatchSoftDelete } from './batch-ops'
import { removeCard } from './card-dust'
import { deletedToast } from './menu-entries'

/** Renaming and deleting permanently, asked from any artifact's menu. */
export function ArtifactDialogs() {
  const dialog = useArtifactsStore((s) => s.dialog)
  const close = (): void => askArtifactDialog(null)
  return (
    <>
      <Dialog open={dialog?.kind === 'rename'} onOpenChange={(open) => !open && close()}>
        <DialogContent className="sm:max-w-md">
          {dialog?.kind === 'rename' && <RenameForm key={dialog.id} dialog={dialog} />}
        </DialogContent>
      </Dialog>
      <Dialog open={dialog?.kind === 'saveToProject'} onOpenChange={(open) => !open && close()}>
        <DialogContent className="sm:max-w-md">
          {dialog?.kind === 'saveToProject' && (
            <SaveToProjectForm key={dialog.id} dialog={dialog} />
          )}
        </DialogContent>
      </Dialog>
      <Dialog open={dialog?.kind === 'saveBack'} onOpenChange={(open) => !open && close()}>
        <DialogContent className="sm:max-w-md">
          {dialog?.kind === 'saveBack' && <SaveBackForm key={dialog.id} dialog={dialog} />}
        </DialogContent>
      </Dialog>
      <DeleteDialog dialog={dialog?.kind === 'delete' ? dialog : null} onClose={close} />
      <BatchDeleteDialog dialog={dialog?.kind === 'deleteBatch' ? dialog : null} onClose={close} />
      <EraseDialog dialog={dialog?.kind === 'erase' ? dialog : null} onClose={close} />
      <BatchEraseDialog dialog={dialog?.kind === 'eraseBatch' ? dialog : null} onClose={close} />
    </>
  )
}

function RenameForm({ dialog }: { dialog: Extract<ArtifactDialog, { kind: 'rename' }> }) {
  const { t } = useTranslation(['artifacts', 'common'])
  const [title, setTitle] = useState(dialog.title)
  const [failed, setFailed] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const trimmed = title.trim()
  const tooLong = longer(trimmed, ARTIFACT_TITLE_CHARS)
  const valid = trimmed.length > 0 && !tooLong

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (!valid || busy) return
    if (trimmed === dialog.title) return askArtifactDialog(null)
    setBusy(true)
    try {
      await renameArtifact(dialog.id, trimmed)
      askArtifactDialog(null)
    } catch (error) {
      setFailed(errorMessage(error))
      setBusy(false)
    }
  }

  return (
    <form className="contents" onSubmit={(event) => void submit(event)}>
      <DialogHeader>
        <DialogTitle>{t('dialog.renameTitle')}</DialogTitle>
      </DialogHeader>
      <Field data-invalid={tooLong || failed !== null || undefined}>
        <FieldLabel htmlFor="artifact-title" className="sr-only">
          {t('dialog.title')}
        </FieldLabel>
        <Input
          id="artifact-title"
          value={title}
          autoFocus
          autoComplete="off"
          spellCheck={false}
          aria-invalid={tooLong || failed !== null || undefined}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => {
            setTitle(event.target.value)
            setFailed(null)
          }}
        />
        {tooLong && (
          <FieldError>{t('dialog.titleTooLong', { count: ARTIFACT_TITLE_CHARS })}</FieldError>
        )}
        {failed !== null && <FieldError>{failed}</FieldError>}
      </Field>
      <DialogFooter>
        <DialogClose render={<Button variant="outline" />}>
          {t('common:actions.cancel')}
        </DialogClose>
        <Button type="submit" disabled={!valid || busy}>
          {t('dialog.rename')}
        </Button>
      </DialogFooter>
    </form>
  )
}

/**
 * Where in the session's project a document is saved, relative to the project, and whether its
 * later versions are written there too. The host checks the path stays inside the project.
 */
function SaveToProjectForm({
  dialog,
}: {
  dialog: Extract<ArtifactDialog, { kind: 'saveToProject' }>
}) {
  const { t } = useTranslation(['artifacts', 'common'])
  const [file, setFile] = useState(() => dialog.synced ?? documentFileName(dialog.title))
  const [sync, setSync] = useState(true)
  const [taken, setTaken] = useState<string | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const trimmed = file.trim()
  const invalid = trimmed !== '' && projectFileProblem(trimmed) !== null
  const valid = trimmed !== '' && !invalid
  // The file it already writes is its own to overwrite.
  const replace = taken === trimmed || trimmed === dialog.synced

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (!valid || busy) return
    setBusy(true)
    setFailed(null)
    try {
      const { path } = await host('artifacts.saveToProject', {
        id: dialog.id,
        version: dialog.version,
        path: trimmed,
        sync,
        replace,
      })
      askArtifactDialog(null)
      toast(t(sync ? 'saveToProject.syncing' : 'saveToProject.saved', { path }))
    } catch (error) {
      if (errorCode(error) === 'conflict' && !replace) setTaken(trimmed)
      else setFailed(errorMessage(error))
      setBusy(false)
    }
  }

  return (
    <form className="contents" onSubmit={(event) => void submit(event)}>
      <DialogHeader>
        <DialogTitle>{t('saveToProject.title')}</DialogTitle>
        <DialogDescription>
          {t('saveToProject.description', { project: basename(dialog.project) })}
        </DialogDescription>
      </DialogHeader>
      <Field data-invalid={invalid || failed !== null || undefined}>
        <FieldLabel htmlFor="artifact-project-file">{t('saveToProject.path')}</FieldLabel>
        <Input
          id="artifact-project-file"
          value={file}
          autoFocus
          autoComplete="off"
          spellCheck={false}
          aria-invalid={invalid || failed !== null || undefined}
          onFocus={(event) => {
            const input = event.currentTarget
            const name = input.value.lastIndexOf('/') + 1
            input.setSelectionRange(name, Math.max(name, input.value.length - 3))
          }}
          onChange={(event) => {
            setFile(event.target.value)
            setFailed(null)
          }}
        />
        {invalid ? (
          <FieldError>{t('saveToProject.invalid')}</FieldError>
        ) : taken === trimmed ? (
          <FieldDescription>{t('saveToProject.taken', { path: trimmed })}</FieldDescription>
        ) : (
          <FieldDescription>{t('saveToProject.pictures')}</FieldDescription>
        )}
        {failed !== null && <FieldError>{failed}</FieldError>}
      </Field>
      <Field orientation="horizontal">
        <FieldContent>
          <FieldLabel htmlFor="artifact-project-sync">{t('saveToProject.sync')}</FieldLabel>
          <FieldDescription>{t('saveToProject.syncDescription')}</FieldDescription>
        </FieldContent>
        <Switch id="artifact-project-sync" checked={sync} onCheckedChange={setSync} />
      </Field>
      <DialogFooter>
        <DialogClose render={<Button variant="outline" />}>
          {t('common:actions.cancel')}
        </DialogClose>
        <Button type="submit" disabled={!valid || busy}>
          {taken === trimmed ? t('saveToProject.replace') : t('saveToProject.save')}
        </Button>
      </DialogFooter>
    </form>
  )
}

/**
 * Asks before a version replaces the Office file the artifact was opened from, saying what of the
 * file does not survive the trip; the user may stop being asked for this file. A file changed
 * outside Kettu since it was opened or last written is replaced only once the user says so.
 */
function SaveBackForm({ dialog }: { dialog: Extract<ArtifactDialog, { kind: 'saveBack' }> }) {
  const { t } = useTranslation(['artifacts', 'common'])
  const [dontAsk, setDontAsk] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [changed, setChanged] = useState(dialog.changed === true)
  const file = basename(dialog.file.path)

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setFailed(null)
    try {
      const { path } = await host('artifacts.saveBack', {
        id: dialog.id,
        version: dialog.version,
        sync: dialog.sync,
        ...(dontAsk && { ask: false }),
        ...(changed && { replace: true }),
      })
      askArtifactDialog(null)
      toast(t(dialog.sync ? 'saveBack.syncing' : 'saveBack.saved', { path }))
    } catch (error) {
      if (!changed && errorCode(error) === 'conflict') setChanged(true)
      else setFailed(errorMessage(error))
      setBusy(false)
    }
  }

  return (
    <form className="contents" onSubmit={(event) => void submit(event)}>
      <DialogHeader>
        <DialogTitle>
          {t(changed ? 'saveBack.changedTitle' : 'saveBack.title', { file })}
        </DialogTitle>
        <DialogDescription>
          {t(changed ? 'saveBack.changedDescription' : 'saveBack.description', {
            version: dialog.version,
            path: dialog.file.path,
          })}
        </DialogDescription>
      </DialogHeader>
      <Field>
        <FieldLabel>{t('saveBack.changes')}</FieldLabel>
        <FieldDescription>{t(`saveBack.lost.${dialog.file.format}`)}</FieldDescription>
        {failed !== null && <FieldError>{failed}</FieldError>}
      </Field>
      <Field orientation="horizontal">
        <Checkbox id="artifact-save-back-ask" checked={dontAsk} onCheckedChange={setDontAsk} />
        <FieldLabel htmlFor="artifact-save-back-ask">{t('saveBack.dontAsk')}</FieldLabel>
      </Field>
      <DialogFooter>
        <DialogClose render={<Button variant="outline" />}>
          {t('common:actions.cancel')}
        </DialogClose>
        <Button
          type="submit"
          autoFocus
          disabled={busy}
          variant={changed ? 'destructive' : 'default'}
        >
          {t(changed ? 'saveBack.replaceAnyway' : 'saveBack.replace')}
        </Button>
      </DialogFooter>
    </form>
  )
}

/** The checkbox that takes a published page down with its artifact; checked by default. */
function UnpublishToo({
  checked,
  onChange,
  count,
}: {
  checked: boolean
  onChange: (checked: boolean) => void
  /** When set, uses plural copy for batch actions naming how many selected items are published. */
  count?: number
}) {
  const { t } = useTranslation('artifacts')
  return (
    <label className="flex items-start gap-2.5 rounded-code bg-subtle px-3 py-2.5 text-left">
      <Checkbox
        checked={checked}
        onCheckedChange={(value) => onChange(value === true)}
        className="mt-0.5"
      />
      <span className="flex flex-col gap-px">
        <span className="text-ui font-medium text-primary">
          {count === undefined ? t('dialog.unpublishToo') : t('dialog.unpublishMany', { count })}
        </span>
        <span className="text-xs text-secondary">
          {count === undefined
            ? t('dialog.unpublishTooDescription')
            : t('dialog.unpublishManyDescription')}
        </span>
      </span>
    </label>
  )
}

function DeleteDialog({
  dialog,
  onClose,
}: {
  dialog: Extract<ArtifactDialog, { kind: 'delete' }> | null
  onClose: () => void
}) {
  const { t } = useTranslation(['artifacts', 'common'])
  // Kept while the dialog closes, so its text does not empty during the exit.
  const [shown, setShown] = useState(dialog)
  const [unpublish, setUnpublish] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (dialog && dialog !== shown) {
    setShown(dialog)
    setUnpublish(true)
    setBusy(false)
    setError(null)
  }
  const remove = async (): Promise<void> => {
    if (!shown || busy) return
    setBusy(true)
    setError(null)
    try {
      if (unpublish) {
        const result = await artifactSharing(shown.id).unpublish(shown.id)
        if ('failed' in result) {
          setError(t(`share.failures.${result.failed}`, { count: CLOUDFLARE_FREE_WORKERS }))
          return
        }
      }
    } catch (failure) {
      setError(errorMessage(failure))
      return
    } finally {
      setBusy(false)
    }
    // Closed first, since the card's dust is read from the window the dialog covers.
    onClose()
    try {
      await removeCard(shown.id, () => deleteArtifact(shown.id))
      deletedToast(shown.id, shown.title)
      shown.onDeleted?.()
    } catch (failure) {
      toast(errorMessage(failure))
    }
  }
  return (
    <AlertDialog open={dialog !== null} onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t('dialog.deleteTitle', { title: shown?.title ?? '' })}
          </AlertDialogTitle>
          <AlertDialogDescription>{t('dialog.deleteDescription')}</AlertDialogDescription>
        </AlertDialogHeader>
        {shown && <UnpublishToo checked={unpublish} onChange={setUnpublish} />}
        {error && <p className="text-xs text-danger">{error}</p>}
        <AlertDialogFooter>
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={busy} onClick={() => void remove()}>
            {t('dialog.delete')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function BatchDeleteDialog({
  dialog,
  onClose,
}: {
  dialog: Extract<ArtifactDialog, { kind: 'deleteBatch' }> | null
  onClose: () => void
}) {
  const { t } = useTranslation(['artifacts', 'common'])
  const [shown, setShown] = useState(dialog)
  const [unpublish, setUnpublish] = useState(true)
  const [busy, setBusy] = useState(false)
  if (dialog && dialog !== shown) {
    setShown(dialog)
    setUnpublish(true)
    setBusy(false)
  }
  const items = shown?.items ?? []
  const count = items.length
  const publishedCount = items.filter((item) => item.published).length

  const confirm = async (): Promise<void> => {
    if (!shown || busy) return
    setBusy(true)
    try {
      const result = await runBatchSoftDelete(shown.items, { unpublishPublished: unpublish })
      onClose()
      if (result.succeededIds.length > 0) shown.onDone?.(result.succeededIds)
    } finally {
      setBusy(false)
    }
  }

  return (
    <AlertDialog open={dialog !== null} onOpenChange={(open) => !open && !busy && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t('dialog.deleteBatchTitle', { count })}</AlertDialogTitle>
          <AlertDialogDescription>
            {t('dialog.deleteBatchDescription', { count: publishedCount })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {publishedCount > 0 && (
          <UnpublishToo checked={unpublish} onChange={setUnpublish} count={publishedCount} />
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={busy} onClick={() => void confirm()}>
            {busy && <TurnDots phase="working" />}
            {busy ? t('dialog.deleting') : t('batch.moveToTrash', { count })}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function BatchEraseDialog({
  dialog,
  onClose,
}: {
  dialog: Extract<ArtifactDialog, { kind: 'eraseBatch' }> | null
  onClose: () => void
}) {
  const { t } = useTranslation(['artifacts', 'common'])
  const onHost = useHostContext()
  const [shown, setShown] = useState(dialog)
  const [unpublish, setUnpublish] = useState(true)
  const [busy, setBusy] = useState(false)
  if (dialog && dialog !== shown) {
    setShown(dialog)
    setUnpublish(true)
    setBusy(false)
  }
  const items = shown?.items ?? []
  const count = items.length
  const publishedCount = items.filter((item) => item.published).length
  const isEmptyTrash = shown?.mode === 'emptyTrash'

  const confirm = async (): Promise<void> => {
    if (!shown || busy) return
    setBusy(true)
    try {
      const result = await runBatchErase(shown.items, {
        mode: shown.mode,
        unpublishPublished: unpublish,
      })
      onClose()
      if (result.succeededIds.length > 0) shown.onDone?.(result.succeededIds)
    } finally {
      setBusy(false)
    }
  }

  return (
    <AlertDialog open={dialog !== null} onOpenChange={(open) => !open && !busy && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {isEmptyTrash ? t('dialog.emptyTrashTitle') : t('dialog.eraseBatchTitle', { count })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t(isEmptyTrash ? 'dialog.emptyTrashDescription' : 'dialog.eraseBatchDescription', {
              count,
              ...onHost,
            })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {publishedCount > 0 && (
          <UnpublishToo checked={unpublish} onChange={setUnpublish} count={publishedCount} />
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={busy} onClick={() => void confirm()}>
            {busy && <TurnDots phase="working" />}
            {busy
              ? t('dialog.erasing')
              : isEmptyTrash
                ? t('dialog.emptyTrashConfirm', { count })
                : t('dialog.eraseBatchConfirm', { count })}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function EraseDialog({
  dialog,
  onClose,
}: {
  dialog: Extract<ArtifactDialog, { kind: 'erase' }> | null
  onClose: () => void
}) {
  const { t } = useTranslation(['artifacts', 'common'])
  const onHost = useHostContext()
  // Kept while the dialog closes, so its text does not empty during the exit.
  const [shown, setShown] = useState(dialog)
  const [unpublish, setUnpublish] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (dialog && dialog !== shown) {
    setShown(dialog)
    setUnpublish(true)
    setBusy(false)
    setError(null)
  }
  const remove = async (): Promise<void> => {
    if (!shown || busy) return
    setBusy(true)
    setError(null)
    try {
      if (unpublish && shown.published) {
        const result = await artifactSharing(shown.id).unpublish(shown.id)
        if ('failed' in result) {
          setError(t(`share.failures.${result.failed}`, { count: CLOUDFLARE_FREE_WORKERS }))
          return
        }
      }
    } catch (failure) {
      setError(errorMessage(failure))
      return
    } finally {
      setBusy(false)
    }
    onClose()
    try {
      await removeCard(shown.id, () => eraseArtifact(shown.id))
    } catch (failure) {
      toast(errorMessage(failure))
    }
  }
  return (
    <AlertDialog open={dialog !== null} onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t('dialog.eraseTitle', { title: shown?.title ?? '' })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t('dialog.eraseDescription', { count: shown?.versions ?? 1, ...onHost })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {shown?.published && <UnpublishToo checked={unpublish} onChange={setUnpublish} />}
        {error && <p className="text-xs text-danger">{error}</p>}
        <AlertDialogFooter>
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={busy} onClick={() => void remove()}>
            {t('dialog.erase')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
