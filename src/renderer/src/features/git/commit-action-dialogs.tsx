import { useId, useState, type FormEvent } from 'react'
import { ArchiveArrowDownIcon, Tag01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  isValidTagName,
  MAX_TAG_MESSAGE_LENGTH,
  MAX_TAG_NAME_LENGTH,
  type GitStatus,
} from '@shared/git'
import { Button } from '@renderer/components/ui/button'
import {
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { DialogList, DialogNote } from '@renderer/components/ui/dialog-parts'
import { Input } from '@renderer/components/ui/input'
import { Spinner } from '@renderer/components/ui/spinner'
import { Textarea } from '@renderer/components/ui/textarea'
import { toast } from '@renderer/components/ui/toast'
import { FileTypeIcon } from '@renderer/features/files/file-type-icon'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorMessage } from '@renderer/lib/host'
import { openGitDialog, useGitStore } from '@renderer/stores/git'
import { runCreateTag } from '@renderer/stores/git-commit-actions'
import { lastLine } from './sync'

/** Local tag form opened from a History commit's context menu or row More button. */
export function CreateTagForm({
  status,
  oid,
  shortOid,
  subject,
  onClose,
}: {
  status: GitStatus
  oid: string
  shortOid: string
  subject: string
  onClose: () => void
}) {
  const { t } = useTranslation(['git', 'common'])
  const nameId = useId()
  const messageId = useId()
  const running = useGitStore((s) => s.running[status.projectPath] ?? null)
  const [name, setName] = useState('')
  const [message, setMessage] = useState('')
  const [error, setError] = useState<string | null>(null)

  const trimmedName = name.trim()
  const valid = trimmedName !== '' && isValidTagName(trimmedName)
  const showInvalid = trimmedName !== '' && !valid
  const creating = running?.kind === 'createTag'
  const canSubmit = valid && running === null

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (!canSubmit) return
    setError(null)
    const trimmedMessage = message.trim()
    const res = await runCreateTag(status.projectPath, {
      name: trimmedName,
      oid,
      ...(trimmedMessage !== '' ? { message } : {}),
    })
    if (res.ok) {
      onClose()
      toast(t('result.tagCreated', { tag: trimmedName }), undefined, { tone: 'success' })
      return
    }
    setError(errorMessage(res.error))
  }

  return (
    <form className="contents" onSubmit={(event) => void submit(event)}>
      <DialogHeader>
        <DialogTitle>{t('dialog.createTag.title')}</DialogTitle>
        <DialogDescription className="[overflow-wrap:anywhere]" title={subject}>
          {t('dialog.createTag.description', { oid: shortOid })}
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-3">
        <div>
          <label
            htmlFor={nameId}
            className="mb-1.5 block text-control font-medium text-primary"
          >
            {t('dialog.createTag.name')}
          </label>
          <Input
            id={nameId}
            value={name}
            autoFocus
            spellCheck={false}
            autoComplete="off"
            maxLength={MAX_TAG_NAME_LENGTH}
            placeholder={t('dialog.createTag.namePlaceholder')}
            disabled={creating}
            aria-invalid={showInvalid || undefined}
            className="h-8.5 font-mono text-code-sm placeholder:font-sans"
            onChange={(event) => {
              setName(event.target.value)
              if (error !== null) setError(null)
            }}
            onKeyDown={(event) => {
              if (
                (event.nativeEvent.isComposing || event.keyCode === 229) &&
                event.key === 'Enter'
              ) {
                event.preventDefault()
              }
            }}
          />
          {showInvalid && (
            <p role="alert" className="mt-1.5 text-caption text-danger">
              {t('dialog.createTag.invalid')}
            </p>
          )}
        </div>
        <div>
          <label
            htmlFor={messageId}
            className="mb-1.5 block text-control font-medium text-primary"
          >
            {t('dialog.createTag.message')}
          </label>
          <Textarea
            id={messageId}
            value={message}
            rows={3}
            maxLength={MAX_TAG_MESSAGE_LENGTH}
            placeholder={t('dialog.createTag.messagePlaceholder')}
            disabled={creating}
            className="min-h-18 resize-none text-control"
            onChange={(event) => {
              setMessage(event.target.value)
              if (error !== null) setError(null)
            }}
          />
        </div>
      </div>
      {error !== null && (
        <DialogNote tone="danger" className="[overflow-wrap:anywhere]">
          <span title={error}>{lastLine(error) || error}</span>
        </DialogNote>
      )}
      <DialogFooter>
        <DialogClose render={<Button variant="outline" size="md" disabled={creating} />}>
          {t('common:actions.cancel')}
        </DialogClose>
        <Button type="submit" size="md" disabled={!canSubmit}>
          {creating ? (
            <Spinner data-icon="inline-start" />
          ) : (
            <Glyph icon={Tag01Icon} data-icon="inline-start" />
          )}
          {t('dialog.createTag.action')}
        </Button>
      </DialogFooter>
    </form>
  )
}

/** Lists uncommitted files that caused cherry-pick, revert, or abort to stop before overwriting. */
export function CommitOverwriteView({
  status,
  operation,
  files,
  log,
  onClose,
}: {
  status: GitStatus
  operation: 'cherryPick' | 'revert' | 'abortOperation'
  files: readonly string[]
  log: string
  onClose: () => void
}) {
  const { t } = useTranslation(['git', 'common'])
  const titleKey =
    operation === 'cherryPick'
      ? 'dialog.commitOverwrite.cherryPickTitle'
      : operation === 'revert'
        ? 'dialog.commitOverwrite.revertTitle'
        : 'dialog.commitOverwrite.abortTitle'
  const canStash =
    operation !== 'abortOperation' &&
    !status.operation &&
    status.changes.conflicted === 0 &&
    status.head.oid !== null

  return (
    <>
      <DialogHeader>
        <DialogTitle className="[overflow-wrap:anywhere]">
          {t(titleKey, { count: files.length })}
        </DialogTitle>
        <DialogDescription>{t('dialog.commitOverwrite.description')}</DialogDescription>
      </DialogHeader>
      <DialogList className="max-h-60 overflow-y-auto">
        {files.map((file) => {
          const slash = file.lastIndexOf('/')
          const name = slash >= 0 ? file.slice(slash + 1) : file
          const folder = slash >= 0 ? file.slice(0, slash) : ''
          return (
            <li
              key={file}
              title={file}
              className="flex h-(--git-row-height) items-center gap-2 px-2.5 text-ui"
            >
              <FileTypeIcon path={file} className="size-4 shrink-0" />
              <span className="min-w-0 shrink truncate text-primary">{name}</span>
              {folder && (
                <span className="min-w-0 flex-1 truncate text-small text-tertiary">{folder}</span>
              )}
            </li>
          )
        })}
      </DialogList>
      <DialogFooter>
        {log !== '' && (
          <Button
            type="button"
            variant="outline"
            size="md"
            className="sm:mr-auto"
            onClick={() => openGitDialog(status.projectPath, { kind: 'log' })}
          >
            {t('failure.showLog')}
          </Button>
        )}
        {canStash && (
          <Button
            type="button"
            variant="outline"
            size="md"
            onClick={() => openGitDialog(status.projectPath, { kind: 'saveStash' })}
          >
            <Glyph icon={ArchiveArrowDownIcon} data-icon="inline-start" />
            {t('pane.changes.stashCurrent')}
          </Button>
        )}
        <DialogClose render={<Button size="md" onClick={onClose} />}>
          {t('common:actions.close')}
        </DialogClose>
      </DialogFooter>
    </>
  )
}
