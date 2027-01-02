import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { DraftQuote, FileQuoteSource } from '@shared/prompt-stash'
import { Button } from '@renderer/components/affect/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Textarea } from '@renderer/components/ui/textarea'
import { clipPassageText, lineRef } from '@renderer/features/files/file-quote'
import { rootFileDisplayPath } from '@renderer/features/files/multi-root'
import { isMod } from '@renderer/lib/platform'
import { editFileQuote } from './draft-quotes'

function locationLabel(file: FileQuoteSource) {
  return lineRef(rootFileDisplayPath(file.root, file.path, file.projectPath), [
    file.startLine,
    file.endLine,
  ])
}

function Excerpt({ text }: { text: string }) {
  return (
    <pre className="max-h-52 overflow-auto rounded-md bg-subtle p-2 font-mono text-caption text-primary">
      {clipPassageText(text)}
    </pre>
  )
}

export function FileQuotePreview({
  file,
  text,
  onOpen,
  onEdit,
}: {
  file: FileQuoteSource
  text: string
  onOpen: (() => void) | null | undefined
  onEdit: (() => void) | undefined
}) {
  const { t } = useTranslation('files')
  const path = locationLabel(file)
  return (
    <div className="flex w-96 max-w-full flex-col gap-2 p-3">
      <div className="flex items-center gap-3 text-caption text-secondary">
        {onOpen ? (
          <button
            type="button"
            className="min-w-0 flex-1 cursor-pointer truncate text-left hover:text-primary"
            title={path}
            onMouseDown={(event) => event.preventDefault()}
            onClick={onOpen}
          >
            {path}
          </button>
        ) : (
          <span className="min-w-0 flex-1 truncate" title={path}>
            {path}
          </span>
        )}
        {onEdit && (
          <Button size="sm" variant="ghost" onClick={onEdit}>
            {file.comment ? t('preview.edit') : t('preview.addNote')}
          </Button>
        )}
      </div>
      <Excerpt text={text} />
      {file.comment && (
        <p className="max-h-32 overflow-auto text-hint whitespace-pre-wrap break-words text-primary">
          {file.comment}
        </p>
      )}
    </div>
  )
}

export function FileQuoteEditor({
  draft,
  quote,
  file,
  onClose,
}: {
  draft: string
  quote: DraftQuote
  file: FileQuoteSource
  onClose: () => void
}) {
  const { t } = useTranslation(['files', 'common', 'composer'])
  const [comment, setComment] = useState(file.comment)
  const [tooLarge, setTooLarge] = useState(false)
  const save = () => {
    if (!editFileQuote(draft, quote.id, comment)) {
      setTooLarge(true)
      return
    }
    onClose()
  }
  return (
    <Dialog
      open
      onOpenChange={(open, details) => {
        if (open) return
        const event = details.event
        if (event instanceof KeyboardEvent && (event.isComposing || event.keyCode === 229)) {
          details.cancel()
          return
        }
        onClose()
      }}
    >
      <DialogContent finalFocus={false}>
        <DialogHeader>
          <DialogTitle className="break-all">{locationLabel(file)}</DialogTitle>
        </DialogHeader>
        <Excerpt text={quote.text} />
        <Textarea
          autoFocus
          value={comment}
          rows={3}
          placeholder={t('note.placeholder')}
          aria-label={t('note.title')}
          onChange={(event) => {
            setTooLarge(false)
            setComment(event.target.value)
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) {
              if (event.key === 'Escape') event.stopPropagation()
              return
            }
            if (event.key === 'Enter' && isMod(event.nativeEvent)) {
              event.preventDefault()
              save()
            }
          }}
        />
        {tooLarge && (
          <p role="alert" className="text-hint text-danger">
            {t('composer:chips.quoteTooLarge')}
          </p>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            {t('common:actions.cancel')}
          </Button>
          <Button onClick={save}>{t('common:unsaved.save')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
