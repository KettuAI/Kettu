// Shared rename and delete dialogs for Bot chats, reused across the Bot workbench and sidebar.

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { BotChat } from '@shared/bots'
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
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { DialogLedger } from '@renderer/components/ui/dialog-parts'
import { Input } from '@renderer/components/ui/input'

export function BotChatRenameDialog({
  target,
  initialTitle,
  onClose,
  onSave,
}: {
  target: BotChat | null
  initialTitle: string
  onClose: () => void
  onSave: (target: BotChat, nextTitle: string) => Promise<void>
}) {
  const { t } = useTranslation(['bots', 'common'])
  const [draft, setDraft] = useState('')
  const [trackedId, setTrackedId] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const targetId = target?.id ?? null
  if (targetId !== trackedId) {
    setTrackedId(targetId)
    if (target) setDraft(initialTitle)
  }

  const submit = async () => {
    if (!target || saving) return
    const nextTitle = draft.trim()
    if (!nextTitle) return
    setSaving(true)
    try {
      await onSave(target, nextTitle)
      onClose()
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open && !saving) onClose()
      }}
    >
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{t('chats.renameTitle')}</DialogTitle>
        </DialogHeader>
        <form
          className="flex flex-col gap-3.5"
          onSubmit={(event) => {
            event.preventDefault()
            void submit()
          }}
        >
          <Input
            autoFocus
            value={draft}
            placeholder={t('chats.renamePlaceholder')}
            maxLength={120}
            disabled={saving}
            onChange={(event) => setDraft(event.target.value)}
          />
          <DialogFooter>
            <Button type="button" variant="outline" size="md" disabled={saving} onClick={onClose}>
              {t('common:actions.cancel')}
            </Button>
            <Button type="submit" size="md" disabled={saving || draft.trim().length === 0}>
              {t('chats.renameSave')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function BotChatDeleteDialog({
  botName,
  target,
  title,
  onClose,
  onArchive,
  onDelete,
}: {
  botName: string
  target: BotChat | null
  title: string
  onClose: () => void
  onArchive: (target: BotChat) => void
  onDelete: (target: BotChat) => void
}) {
  const { t } = useTranslation(['bots', 'common'])
  const [shown, setShown] = useState<{ target: BotChat; title: string } | null>(null)
  if (target && (shown?.target.id !== target.id || shown.title !== title)) {
    setShown({ target, title })
  }
  const active = target ?? shown?.target ?? null
  const shownTitle = target ? title : (shown?.title ?? '')

  return (
    <AlertDialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {active ? t('chats.deleteTitle', { title: shownTitle }) : ''}
          </AlertDialogTitle>
          <AlertDialogDescription>{t('chats.deleteBody')}</AlertDialogDescription>
        </AlertDialogHeader>
        <DialogLedger
          rows={[
            {
              label: t('common:dialog.stays'),
              items: [t('chats.deleteStaysBot', { name: botName }), t('chats.deleteStaysWork')],
            },
          ]}
        />
        <AlertDialogFooter>
          {active && !active.archived && (
            <Button
              type="button"
              variant="outline"
              size="md"
              className="sm:mr-auto"
              onClick={() => {
                onClose()
                onArchive(active)
              }}
            >
              {t('chats.deleteInsteadArchive')}
            </Button>
          )}
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={() => {
              if (!target) return
              onClose()
              onDelete(target)
            }}
          >
            {t('chats.deleteConfirm')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
